'use strict';
// Explicit private one-shot bootstrap only; serving roles never import this file.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const generic=require('../generic-oidc/adapter'),profile=require('./profile');
const fail=generic.fail;
function mergeEnvironment(before,adapter,connection){if(Object.keys(before).some(key=>key.startsWith('OIDC_')))fail('IDP_EXISTING_HUMAN_CONFIG');const selected=generic.environment(adapter);return{...before,...selected,ENABLE:[...new Set((before.ENABLE||'').split(/\s+/).filter(Boolean).concat('oidc'))].join(' '),OIDC_POSTGRES_CONNECTION:connection,
 // Human session keys derive in process from the role's deployment signing secret
 // (NS_SIGNING_SECRET_FILE, decision deployment-signing-secret): no Vault block or token.
 OIDC_ACCESS_CONFIG:JSON.stringify({version:1,registry:true,issuer:'https://sessions-'+adapter.clientId+'.synthetic.invalid',audiences:{data:'idp-human-data',management:'idp-human-management'}})};}
function atomic(file,value){const temporary=file+'.idp-'+crypto.randomBytes(12).toString('hex');try{fs.writeFileSync(temporary,JSON.stringify(value)+'\n',{mode:0o600,flag:'wx'});fs.renameSync(temporary,file);}finally{if(fs.existsSync(temporary))fs.unlinkSync(temporary);}}
async function install(){
 if(process.env.NS_IDP_INSTALL!=='1')fail('IDP_INSTALL_OPT_IN');
 const root='/run/idp',p=profile.validate(JSON.parse(generic.privateBytes(root+'/private/profile.json'))),provider=JSON.parse(generic.privateBytes(root+'/artifacts/provider.json'));
 if(provider.nonce!==p.nonce||provider.people.length!==p.bindings.length)fail('IDP_PROVIDER_IDENTITY');
 const source=require('/opt/app/deploy/multitenant/bootstrap'),options=source.input();
 const complete=JSON.parse(generic.privateBytes('/state/bootstrap/complete.json'));
 if(complete.sourceCommit!==p.coreCommit||complete.deployCommit!==p.deployCommit||options.sourceCommit!==p.coreCommit)fail('IDP_SOURCE_IDENTITY');
 const begun='/state/bootstrap/idp-'+p.nonce+'.started.json',done='/state/bootstrap/idp-'+p.nonce+'.complete.json';
 if(fs.existsSync(begun)||fs.existsSync(done))fail('IDP_INSTALL_ALREADY_ATTEMPTED');
 const originals=[...p.apiServices,'tenant-admin'].map(name=>{const file='/state/'+name+'/env.json',before=JSON.parse(generic.privateBytes(file));if(Object.keys(before).some(key=>key.startsWith('OIDC_')))fail('IDP_EXISTING_HUMAN_CONFIG');return{name,file,before};});
 const {Client}=require('/opt/app/node_modules/pg'),client=new Client({connectionString:options.pg.toString(),connectionTimeoutMillis:5000,statement_timeout:5000});
 // The session store connects as the service's own login (its group role holds the store's grants).
 const own={'tenant-admin':'ns_owner_writer_pg'},login=name=>generic.privateBytes('/state/'+name+'/'+(own[name]||'ns_api_pg')).toString('utf8').trim();
 try{
  await client.connect();
  for(const row of provider.people){
   if(!p.bindings.some(binding=>binding.tenant===row.tenant&&binding.principal===row.principal&&binding.origin===row.origin&&JSON.stringify(binding.purposes)===JSON.stringify(row.purposes)))fail('IDP_BINDING_CHANGED');
   const alias=(await client.query('SELECT tenant_id,state FROM nightscout.tenant_registry_lookup($1,$2)',[new URL(row.origin).hostname,'alias'])).rows;
   if(alias.length!==1||alias[0].tenant_id!==row.tenant||alias[0].state!=='active')fail('IDP_ORIGIN_NOT_CURRENT');
   const subject=(await client.query('SELECT subject_id FROM nightscout.tenant_authorization_subjects WHERE tenant_id=$1 AND subject_id=$2',[row.tenant,row.principal])).rows;
   if(subject.length!==1)fail('IDP_EXISTING_PRINCIPAL_REQUIRED');
   if(row.purposes.includes('management')){const actor=(await client.query('SELECT active FROM nightscout.tenant_owner_actors WHERE tenant_id=$1 AND principal=$2 AND consumer=$3',[row.tenant,row.principal,'compose-owner'])).rows;if(actor.length!==1||actor[0].active!==true)fail('IDP_EXISTING_OWNER_AUTHORITY_REQUIRED');const settings=(await client.query('SELECT active,can_configure FROM nightscout.tenant_owner_configuration_authority WHERE tenant_id=$1 AND principal=$2 AND consumer=$3',[row.tenant,row.principal,'compose-owner'])).rows;if(settings.length!==1||!settings[0].active||!settings[0].can_configure)fail('IDP_EXISTING_SETTINGS_AUTHORITY_REQUIRED');}
  }
  source.writePrivate(begun,{version:1,nonce:p.nonce,source:{core:p.coreCommit,deploy:p.deployCommit}});
  await client.query('BEGIN');
  for(let i=0;i<provider.people.length;i++){const row=provider.people[i];await client.query("SELECT set_config('app.current_tenant_id',$1,true)",[row.tenant]);const credential='idp_'+p.nonce.slice(0,8)+'_'+i;
   await client.query('INSERT INTO nightscout.access_credentials (tenant_id,credential_id,subject_id,generation,enabled) VALUES ($1,$2,$3,1,true)',[row.tenant,credential,row.principal]);
   await client.query('INSERT INTO nightscout.human_identities (tenant_id,issuer,provider_subject,subject_id,credential_id,enabled,generation,purposes) VALUES ($1,$2,$3,$4,$5,true,1,$6)',[row.tenant,profile.adapter(p).issuer,row.providerSubject,row.principal,credential,row.purposes]);
  }
  await client.query('COMMIT');
  const selected={...profile.adapter(p),secretFile:root+'/private/client-secret',cookieKeyFile:root+'/private/cookie-key'};
  for(const {name,file,before}of originals){source.writePrivate('/state/bootstrap/idp-'+p.nonce+'-'+name+'.backup.json',before);atomic(file,mergeEnvironment(before,selected,login(name)));}
  source.writePrivate(done,{version:1,nonce:p.nonce,source:{core:p.coreCommit,deploy:p.deployCommit},people:provider.people.map(({username,...row})=>row),signing:{mode:'deployment-derived'}});
  console.log('IDP_HUMAN_BINDING_INSTALLED');
 }finally{await client.end().catch(()=>{});}
}
if(require.main===module)install().catch(error=>{console.error(/^[A-Z0-9_]{1,96}$/.test(error?.code||'')?error.code:'IDP_INSTALL_REFUSED');process.exitCode=1;});
module.exports={mergeEnvironment};
