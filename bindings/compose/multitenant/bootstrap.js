#!/usr/bin/env node
'use strict';

// One-shot provisioning for a dedicated synthetic Compose or Kubernetes database. It consumes the
// credentials seeded before apply (credentials.js, mounted read-only), installs core's schema
// (migrate up) and creates the PostgreSQL logins and Vault tokens from them. Role documents are
// rendered before apply (render.js); this step writes only its own custody (Vault initialization, completion) and never a role document.
// Serving processes never import this module and receive no provisioning credential.
const fs=require('node:fs'),path=require('node:path');
const plan=require('./config');
const fail=code=>Object.assign(new Error(code),{code});
// The per-statement timeout of the schema install; unset takes core's (60 s).
function migrationTimeout(env=process.env) {
  const value=env.NS_MIGRATION_STATEMENT_TIMEOUT_MS;
  if (value === undefined) return undefined;
  if (!/^[1-9][0-9]*$/.test(value) || Number(value) > 600000) throw fail('BOOTSTRAP_MIGRATION_TIMEOUT_INVALID');
  return Number(value);
}
function input(env=process.env) {
  if(env.NS_COMPOSE_BOOTSTRAP!=='1'||!/^\/[\w/.-]+$/.test(env.NS_BOOTSTRAP_OUTPUT||'')||! /^[a-f0-9]{40}$/.test(env.NS_SOURCE_COMMIT||''))throw fail('EXPLICIT_COMPOSE_BOOTSTRAP_REQUIRED');
  let pg;
  if(env.NS_BOOTSTRAP_POSTGRES_URL)pg=new URL(env.NS_BOOTSTRAP_POSTGRES_URL);
  else {
    const password=fs.readFileSync(env.NS_POSTGRES_PASSWORD_FILE,'utf8').trim();
    if(!password)throw fail('BOOTSTRAP_POSTGRES_PASSWORD_REQUIRED');
    pg=new URL('postgres://postgres@postgres:5432/nightscout_compose_test');pg.password=password;
  }
  if(!['postgres:','postgresql:'].includes(pg.protocol)||!pg.username||!pg.password||decodeURIComponent(pg.pathname)!=='/nightscout_compose_test'||pg.search||pg.hash)throw fail('DEDICATED_SYNTHETIC_DATABASE_REQUIRED');
  const vault=new URL(env.VAULT_ADDR||'https://vault:8200');
  const bootstrapVault = new URL(env.NS_BOOTSTRAP_VAULT_ADDR || vault.origin);
  for (const endpoint of [vault, bootstrapVault]) {
    if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.pathname !== '/' || endpoint.search || endpoint.hash) throw fail('BOOTSTRAP_VAULT_HTTPS_REQUIRED');
  }
  const credentials=env.NS_CREDENTIALS_DIR||'/run/ns-credentials';
  if(!/^\/[\w/.-]+$/.test(credentials))throw fail('BOOTSTRAP_CREDENTIALS_REQUIRED');
  const deployCommit=env.NS_DEPLOY_COMMIT||env.NS_SOURCE_COMMIT;
  if(!/^[a-f0-9]{40}$/.test(deployCommit))throw fail('BOOTSTRAP_DEPLOY_IDENTITY_INVALID');
  const migrationStatementTimeoutMs = migrationTimeout(env);
  return {deployCommit,pg,vault,bootstrapVault,credentials:path.resolve(credentials),output:path.resolve(env.NS_BOOTSTRAP_OUTPUT),sourceCommit:env.NS_SOURCE_COMMIT,migrationStatementTimeoutMs};
}
// Bootstrap custody files stay indented for the people who read them.
function writePrivate(filename,value) {
  fs.mkdirSync(path.dirname(filename),{recursive:true,mode:0o700});
  fs.writeFileSync(filename,JSON.stringify(value,null,2)+'\n',{mode:0o600,flag:'wx'});
}
// credentials.read admits hex only, so the literal cannot break out of its quotes.
function loginSQL(role,password) {
  if(!/^[a-f0-9]{64}$/.test(password))throw fail('SEEDED_CREDENTIAL_INVALID');
  return 'CREATE ROLE '+plan.quote(role)+" LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD '"+password+"'";
}
// A restored or repeated lab must be writer-driven, the only input transport. Writer-driven
// fixtures carry no subscriptions, so they are K-free: one seed serves any evaluator K (decision
// statefulset-ordinal-scaling, amended 2026-11-20). A pgstream or unmarked fixture is refused.
function restoreCheck(complete){
  if(complete.inputTransport!=='writer-driven')throw fail('BOOTSTRAP_INPUT_TRANSPORT_CHANGED_RECREATE_DEMO');
}
async function bootstrap(options) {
  const workers=require('./evaluator-workers'),evaluatorWorkers=workers.selection();
  const {pg,bootstrapVault = options.vault,output,sourceCommit,deployCommit}=options;
  const privateDirectory=path.join(output,'bootstrap');fs.mkdirSync(privateDirectory,{recursive:true,mode:0o700});
  const initFile=path.join(privateDirectory,'vault-init.json'),completeFile=path.join(privateDirectory,'complete.json'),startedFile=path.join(privateDirectory,'started.json');
  async function request(resource,body,token,method=body===undefined?'GET':'POST'){
    const response=await fetch(bootstrapVault.origin+'/v1/'+resource,{method,headers:{'Content-Type':'application/json',...(token?{'X-Vault-Token':token}:{})},
      ...(body===undefined?{}:{body:JSON.stringify(body)}),redirect:'manual',signal:AbortSignal.timeout(10000)});
    if(!response.ok){await response.body?.cancel();throw fail('BOOTSTRAP_VAULT_REFUSED');}
    return response.status===204?{}:response.json();
  }
  let initialization;
  // Only repeat the read. An ambiguous initialization or unseal must never be replayed.
  let status;
  const deadline = Date.now() + 60000;
  for (;;) {
    try {
      status = await request('sys/init');
      break;
    } catch (error) {
      if (Date.now() >= deadline || !['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN'].includes(error.cause?.code)) throw error;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }
  // Vault's own unseal key and root token come from initialization and stay in this step's
  // private state; the role tokens below carry seeded ids.
  if(!status.initialized){
    if(fs.existsSync(initFile))throw fail('BOOTSTRAP_VAULT_STATE_CHANGED');
    initialization=await request('sys/init',{secret_shares:1,secret_threshold:1});
    writePrivate(initFile,initialization);
  }else{
    if(!fs.existsSync(initFile))throw fail('BOOTSTRAP_VAULT_CUSTODY_MISSING');
    initialization=JSON.parse(fs.readFileSync(initFile,'utf8'));
  }
  const seal=await request('sys/seal-status');
  if(seal.sealed){const unsealed=await request('sys/unseal',{key:initialization.keys_base64[0]});if(unsealed.sealed)throw fail('BOOTSTRAP_VAULT_UNSEAL_REFUSED');}
  // Fresh seed and every later start (a repeat up, an upgrade, a restored fixture at another core or deploy commit)
  // run the same ensure steps (converge below), so an existing deployment ends in the state a fresh seed at this
  // commit produces. Only the custody records differ.
  const existing=fs.existsSync(completeFile),complete=existing?JSON.parse(fs.readFileSync(completeFile,'utf8')):null;
  if(existing)restoreCheck(complete);
  else if(fs.existsSync(startedFile))throw fail('BOOTSTRAP_PARTIAL_RECREATE_DEMO');
  const seeded=require('./credentials').read(options.credentials);
  if(!existing)writePrivate(startedFile,{version:2,sourceCommit,deployCommit});
  const {Client}=require('pg'),admin=new Client({connectionString:pg.toString(),connectionTimeoutMillis:10000,statement_timeout:10000});
  await admin.connect();
  let result;
  try{
    if(!existing){
      // This script owns a dedicated database. It never adopts an existing schema or login on a fresh seed;
      // a partial run must be inspected and its demo volumes replaced. The group roles are cluster-wide and may exist.
      const schema=await admin.query('SELECT 1 FROM pg_namespace WHERE nspname=$1',[require('../../lib/migrations/postgres-check').SCHEMA]);
      const roles=await admin.query('SELECT 1 FROM pg_roles WHERE rolname=ANY($1::text[])',[Object.values(plan.LOGINS)]);
      if(schema.rowCount||roles.rowCount)throw fail('BOOTSTRAP_OBJECTS_ALREADY_EXIST');
    }
    result=await converge({admin,pg,seeded,options,request,rootToken:initialization.root_token});
  }finally{await admin.end();}
  if(existing){
    const seededFrom=complete.seededFrom||complete.sourceCommit;
    if(complete.sourceCommit!==sourceCommit||complete.deployCommit!==deployCommit){
      require('./render').write(completeFile,JSON.stringify({...complete,sourceCommit,deployCommit,seededFrom},null,2)+'\n');
    }
    return {state:'existing-demo-unsealed',sourceCommit,seededFrom};
  }
  writePrivate(completeFile,{version:2,sourceCommit,deployCommit,registryMode:true,inputTransport:'writer-driven',evaluatorWorkers:evaluatorWorkers?.workers});
  return {state:'synthetic-infrastructure-ready',...Object.fromEntries(Object.entries(result).filter(([,state])=>state==='ready')),sourceCommit};
}
// The deployment's database and Vault state, one definition for the fresh seed and every later start.
async function converge({admin,pg,seeded,options,request,rootToken}){
  const states=await ensureDatabase({admin,pg,seeded,options});
  await require('./registry-bootstrap').ensure({request,rootToken,tokens:seeded.vault});
  await require('./vcpool').vault({credentials:options.credentials,request,rootToken});
  return states;
}
// The whole of database provisioning (core contracts C3(7), C6(3)): core's schema, group roles and grants are
// installed by migrate up as this admin; then one login per group role the deployment runs, a member of that
// role and of nothing else. A login that exists keeps its password, so a start never rotates a running role's
// credential. The admin needs no superuser (core migrations/postgres/0001_tenancy.sql lists what it needs).
// Group roles are cluster-wide: installs into two databases of one cluster run one after the other.
async function ensureDatabase({admin,pg,seeded,options}){
  await migrate(pg,options);
  const optional={vcpool:require('./vcpool').read(options.credentials)?.postgres,migration:require('./migration').read(options.credentials),seal:require('./seal').read(options.credentials)};
  const passwords={...seeded.postgres,...optional.vcpool,...(optional.migration?{migration:optional.migration}:{}),...optional.seal};
  for(const [kind,password]of Object.entries(passwords)){
    const login=plan.LOGINS[kind];
    if(!(await admin.query('SELECT 1 FROM pg_roles WHERE rolname=$1',[login])).rowCount)await admin.query(loginSQL(login,password));
    await admin.query('GRANT '+plan.quote(plan.group(kind))+' TO '+plan.quote(login));
  }
  // Core contract C6(3): a constant-true policy names only the trusted group roles, and neither holds a clinical write.
  await require('../../lib/trusted-worker/policy-check').assertTrustedPolicies(admin,{trusted:[plan.group('evaluator'),plan.group('realtime')]});
  return Object.fromEntries(Object.entries(optional).map(([name,found])=>[name,found?'ready':'not-seeded']));
}
// Brings the schema forward: core's numbered SQL files, each in one transaction with its ledger row.
async function migrate(pg,{migrationStatementTimeoutMs:statementTimeoutMs}={}){
  return require('../../lib/migrations/postgres').run('up',{direct:true,connectionString:pg.toString(),...(statementTimeoutMs===undefined?{}:{statementTimeoutMs})});
}
// Failure report: the stable code first (unchanged contract), then the underlying message and the
// top stack frames so an uncoded refusal (for example a core config loader's size limit) is
// diagnosable from the bootstrap output alone. Credentials never appear: URL userinfo, password
// clauses, Vault tokens, JWT-shaped strings and long hex runs (generated passwords) are redacted.
function redact(text){
  return String(text).slice(0,2000)
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@'"]*@/gi,'$1<redacted>@')
    .replace(/\b(password|passwd|pwd|secret|token)(\s*[=:]\s*)('[^']*'|"[^"]*"|[^\s,;&)]+)/gi,'$1$2<redacted>')
    .replace(/\b(password)(\s+)('[^']*'|"[^"]*")/gi,'$1$2<redacted>')
    .replace(/\bhv[sbr]\.[A-Za-z0-9_-]{8,}/g,'<redacted-vault-token>')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}(\.[A-Za-z0-9_-]*){1,2}/g,'<redacted-jwt>')
    .replace(/\b[a-f0-9]{32,}\b/gi,'<redacted-hex>');
}
function report(error){
  const code=/^[A-Z0-9_]{1,80}$/.test(error?.code||'')?error.code:'COMPOSE_BOOTSTRAP_FAILED';
  const frames=String(error?.stack||'').split('\n').filter(line=>/^\s+at /.test(line)).slice(0,3)
    .map(line=>redact(line.trim().slice(3).replace(/(\(|^)\/opt\/app\//,'$1')));
  const out={error:code,detail:redact((error?.name&&error.name!=='Error'?error.name+': ':'')+(error?.message??String(error)))};
  if(frames.length)out.at=frames;
  if(error?.cause)out.cause=redact(error.cause?.message??String(error.cause));
  return out;
}
if(require.main===module){Promise.resolve().then(()=>{if(process.argv.length>2)throw fail('BOOTSTRAP_USAGE');return bootstrap(input());}).then(result=>process.stdout.write(JSON.stringify(result)+'\n')).catch(error=>{process.stderr.write(JSON.stringify(report(error))+'\n');process.exitCode=1;});}
module.exports={input,migrationTimeout,writePrivate,bootstrap,converge,ensureDatabase,migrate,loginSQL,redact,report,restoreCheck};
