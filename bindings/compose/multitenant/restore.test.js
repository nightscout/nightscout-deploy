'use strict';

// Source-only driver controls. No database, listener, container or product
// restore verdict: these prove that the demonstration refuses false witnesses.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { validateConfig, argumentsFor, recoveryController, recover } = require('./restore');
const { runDemo, request } = require('./demo');
const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
const env = { A_TOKEN: 'private-a-token', B_TOKEN: 'private-b-token', NS_OPERATOR_PG: 'postgres://operator:private-password@postgres/demo',
  NS_SOURCE_COMMIT: 'a'.repeat(40), NS_DEMO_CONFIRM_SYNTHETIC: '1' };
const config = () => ({ version: 1, tenants: [{ id: A, host: 'one.example.test', tokenEnv: 'A_TOKEN' }, { id: B, host: 'two.example.test', tokenEnv: 'B_TOKEN' }],
  apiOrigin: 'http://api:1337', control: { namespace: 'control', locks: [{ tenant: A, key: '1' }, { tenant: B, key: '2' }] },
  namespaces: { entries: 'demo_entries' }, catalogues: [{ kind: 'entries', candidate: {} }], drainTimeoutMs: 5000 });

test('operator config refuses a public target, shared lock and missing explicit drain bound', () => {
  assert.equal(validateConfig(config(), env).control.namespace, 'control');
  const external = config(); external.apiOrigin = 'https://example.com';
  assert.throws(() => validateConfig(external, env), { code: 'COMPOSE_OPERATOR_CONFIG_REFUSED' });
  const lock = config(); lock.control.locks[1].key = '1';
  assert.throws(() => validateConfig(lock, env), { code: 'COMPOSE_OPERATOR_CONFIG_REFUSED' });
  const noBound = config(); delete noBound.drainTimeoutMs;
  assert.throws(() => validateConfig(noBound, env), { code: 'COMPOSE_OPERATOR_CONFIG_REFUSED' });
  assert.equal(validateConfig(config(), env).drainTimeoutMs, 5000);
  // legacy-topology-retirement: the intakeProfile selection is refused; nativeSelection is the only shape.
  assert.throws(() => validateConfig({ ...config(), intakeProfile: {} }, env), { code: 'COMPOSE_OPERATOR_CONFIG_REFUSED' });
});

test('operator config accepts the lean storage-key schema as namespaces.storageKeys, and only that non-kind key', () => {
  // As render.js writes it: config.js layout puts the storage-key schema in namespaces.storageKeys.
  const rendered = config(); rendered.namespaces.storageKeys = 'demo_storage_keys';
  assert.equal(validateConfig(rendered, env).namespaces.storageKeys, 'demo_storage_keys');
  const other = config(); other.namespaces.otherKeys = 'demo_other';
  assert.throws(() => validateConfig(other, env), { code: 'COMPOSE_OPERATOR_CONFIG_REFUSED' });
  const badValue = config(); badValue.namespaces.storageKeys = 'Demo-Keys';
  assert.throws(() => validateConfig(badValue, env), { code: 'COMPOSE_OPERATOR_CONFIG_REFUSED' });
  const shared = config(); shared.namespaces.storageKeys = 'demo_entries';
  assert.throws(() => validateConfig(shared, env), { code: 'COMPOSE_OPERATOR_CONFIG_REFUSED' });
});

test('operator CLI requires an explicit tenant, private directory and exact restore digest', () => {
  assert.equal(argumentsFor(['export', '--tenant', A, '--directory', '/run/ns-artifacts']).command, 'export');
  assert.throws(() => argumentsFor(['restore', '--tenant', A, '--directory', '/run/ns-artifacts']), { code: 'COMPOSE_OPERATOR_USAGE' });
  assert.throws(() => argumentsFor(['export', '--tenant', A, '--directory', '../artifact']), { code: 'COMPOSE_OPERATOR_USAGE' });
  assert.equal(argumentsFor(['restore', '--tenant', A, '--directory', '/run/ns-artifacts', '--digest', 'a'.repeat(64)]).digest, 'a'.repeat(64));
  assert.equal(argumentsFor(['export', '--tenant', A, '--directory', '/run/ns-artifacts', '--rows', '250000']).rows, 250000);
  assert.throws(() => argumentsFor(['export', '--tenant', A, '--directory', '/run/ns-artifacts', '--rows', '1.5']), { code: 'COMPOSE_OPERATOR_USAGE' });
  assert.throws(() => argumentsFor(['restore', '--tenant', A, '--directory', '/run/ns-artifacts', '--digest', 'a'.repeat(64), '--rows', '1']), { code: 'COMPOSE_OPERATOR_USAGE' });
  // Export statement timeout: 10 s floor plus rows at the declared rate (5,000 rows/s by default).
  const { exportTimeoutMs } = require('./restore');
  assert.deepEqual([exportTimeoutMs(undefined, {}), exportTimeoutMs(0, {}), exportTimeoutMs(1, {}), exportTimeoutMs(250000, {})], [10000, 10000, 11000, 60000]);
  assert.equal(exportTimeoutMs(250000, { NS_EXPORT_ROWS_PER_SECOND: '1000' }), 260000);
  for (const [rows, rate] of [[-1, '5000'], [1.5, '5000'], [1, '0'], [1, 'fast'], [1e13, '1']]) {
    assert.throws(() => exportTimeoutMs(rows, { NS_EXPORT_ROWS_PER_SECOND: rate }), { code: 'COMPOSE_OPERATOR_EXPORT_BUDGET_INVALID' });
  }
});

test('interrupted-restore recovery takes a tenant, resume takes the reported claim, and both use a plain pool', async () => {
  const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  assert.equal(argumentsFor(['inspect', '--tenant', A]).command, 'inspect');
  assert.equal(argumentsFor(['resume', '--tenant', A, '--claim', C]).claimId, C);
  for (const args of [['resume', '--tenant', A], ['inspect', '--tenant', A, '--claim', C], ['resume', '--tenant', A, '--claim', 'not-a-claim'],
    ['inspect', '--tenant', A, '--directory', '/run/ns-artifacts'], ['export', '--tenant', A, '--directory', '/run/ns-artifacts', '--claim', C]]) {
    assert.throws(() => argumentsFor(args), { code: 'COMPOSE_OPERATOR_USAGE' });
  }
  const controller = recoveryController(validateConfig(config(), env), { connect () {} });
  assert.deepEqual(Object.keys(controller).sort(), ['close', 'inspect', 'resume']);
  await controller.close();
  await assert.rejects(recover(validateConfig(config(), env), 'inspect', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', undefined, env), { code: 'COMPOSE_OPERATOR_TENANT_REFUSED' });
});

test('HTTP failures with sensitive bodies are refused without returning their payload', async () => {
  let cancelled = false;
  await assert.rejects(request(config(), config().tenants[0], '/api/v3/entries', { env,
    fetchImpl: async () => ({ status: 403, body: { cancel: async () => { cancelled = true; } }, json: () => { throw new Error(env.A_TOKEN); } }) }),
  error => error.code === 'COMPOSE_DEMO_REQUEST_REFUSED');
  // The tenant must be one of the exact selected objects, not a forged copy.
  const c = config();
  await assert.rejects(request(c, c.tenants[0], '/api/v3/entries', { env,
    fetchImpl: async () => ({ status: 403, body: { cancel: async () => { cancelled = true; } } }) }),
  error => error.code === 'COMPOSE_DEMO_EXCHANGE_REFUSED' && !error.message.includes(env.A_TOKEN));
  assert.equal(cancelled, true);
});

function scenario (control) {
  const c = config(), rows = new Map([[A, new Map()], [B, new Map()]]); let stamp = 1794000000000, snapshot, count = 0;
  const call = async (unused, tenant, route, options = {}) => {
    const id = route.split('/')[4], table = rows.get(tenant.id);
    if (route.includes('/history/')) return { status: 200, result: [...table.values()].filter(row => row.srvModified > Number(route.split('/history/')[1].split('?')[0])) };
    if (options.method === 'PUT') table.set(id, { ...structuredClone(options.body), srvCreated: ++stamp, srvModified: stamp });
    else if (options.method === 'PATCH') table.set(id, { ...table.get(id), ...options.body, srvModified: ++stamp });
    return { status: 200, result: structuredClone(table.get(id)) };
  };
  return { config: c, env, call, now: () => stamp,
    uuid: () => '00000000-0000-4000-8000-' + String(++count).padStart(12, '0'),
    capture: async () => { snapshot = structuredClone(rows.get(A)); return { digest: 'a'.repeat(64), manifest: { tenant: A } }; }, save: async () => {},
    restore: async (unused, artifact, unusedEnv, hooks) => {
      if (control !== 'no-during') await hooks.onRow();
      const live = rows.get(A);
      if (control !== 'no-restore') for (const [id, doc] of snapshot) live.set(id, { ...doc, srvModified: ++stamp });
      if (control !== 'no-tombstone') for (const [id, doc] of live) if (!snapshot.has(id)) live.set(id, { ...doc, isValid: false, srvModified: ++stamp });
      if (control === 'b-corruption') rows.get(B).values().next().value.sgv = 999;
      await hooks.onCommitted({}); return {};
    } };
}

test('demo ordinary protocol passes; missing A restoration, deletion, B progress or B fidelity fail', async () => {
  assert.equal((await runDemo(scenario())).state, 'passed');
  await assert.rejects(runDemo(scenario('no-restore')), /COMPOSE_DEMO_A_NOT_RESTORED/);
  await assert.rejects(runDemo(scenario('no-tombstone')), /COMPOSE_DEMO_FORWARD_DELETION_MISSING/);
  await assert.rejects(runDemo(scenario('no-during')), { code: 'COMPOSE_DEMO_REQUIRED_PHASE_NOT_OBSERVED' });
  await assert.rejects(runDemo(scenario('b-corruption')), /COMPOSE_DEMO_OLD_B_CHANGED/);
  assert.equal((await runDemo(scenario())).state, 'passed');
});

test('static and registry operators can start without a participant manifest',()=>{
  const registry=config();delete registry.control.participants;
  assert.deepEqual(validateConfig(registry,env).control.locks,registry.control.locks);
  registry.control.registry={namespace:'synthetic_registry'};
  assert.deepEqual(validateConfig(registry,env).control.registry,registry.control.registry);
  for(const value of [{namespace:'public'},{namespace:'pg_catalog'},{namespace:'information_schema'},{namespace:'synthetic_registry',tenants:[A]},{namespace:'registry:synthetic_registry'}]){
    registry.control.registry=value;assert.throws(()=>validateConfig(registry,env),{code:'COMPOSE_OPERATOR_CONFIG_REFUSED'});
  }
});

test('demo retries only typed warming GET exchange/read with the original absolute signal; other refusals and writes stay terminal',async()=>{
  const c=config(),tenant=c.tenants[0],issued={token:'a.b.c',iat:1,exp:28801,sub:'synthetic',permissionGroups:[['api:*:read']]};
  const response=(status,value)=>({status,json:async()=>value,body:{cancel:async()=>{}}});
  let calls=0;const signals=[];
  const fetchImpl=async(url,options)=>{calls++;signals.push(options.signal);if(calls===1||calls===3)return response(503,{error:'TENANT_WARMING'});return response(200,calls===2?issued:{status:200,result:[]});};
  assert.deepEqual((await request(c,tenant,'/api/v3/entries',{env,fetchImpl})).result,[]);
  assert.equal(calls,4);assert.equal(signals[0],signals[1]);assert.equal(signals[2],signals[3]);
  for(const code of ['AUTHORITY_UNAVAILABLE','OTHER']){let count=0;await assert.rejects(request(c,tenant,'/api/v3/entries',{env,fetchImpl:async()=>{count++;return response(503,{error:code});}}),{code:'COMPOSE_DEMO_EXCHANGE_REFUSED'});assert.equal(count,1);}
  let mutations=0;await assert.rejects(request(c,tenant,'/api/v3/entries',{env,method:'POST',body:{},fetchImpl:async(url,options)=>{if(options.method==='GET')return response(200,issued);mutations++;return response(503,{error:'TENANT_WARMING'});}}),{code:'COMPOSE_DEMO_HTTP_REFUSED'});assert.equal(mutations,1);
});
