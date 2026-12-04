'use strict';
// The cohort move command (move.js, core C6(3) and C6(5)): enroll each tenant, then load. No granting
// step: restore authority is per deployment and operator role. Injected HTTP; no listener or database.
const test = require('node:test'), assert = require('node:assert/strict');
const { move, validate, httpPost } = require('./move');
const http = require('node:http');
const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
const plan = () => ({ cohort: 'c1', tenants: [
  { tenant: A, hostname: 'a.example.test', legacyUpstream: 'https://legacy-a.example.test', source: 'rest:a' },
  { tenant: B, hostname: 'b.example.test', legacyUpstream: 'https://legacy-b.example.test', activity: 'paused' }] });
// `revoked`: core refuses that tenant's load window (an inactive authority row, C6(5)); the load answers not ok.
function harness ({ revoked, enrollStatus = 200 } = {}) {
  const calls = [];
  return { calls,
    post: async (path, body) => {
      calls.push(['post', path, body]);
      if (path.endsWith('/enroll')) return { status: enrollStatus, body: { ok: enrollStatus === 200 } };
      const checked = body.tenants.map(tenant => ({ name: tenant, ok: tenant !== revoked }));
      return { status: 200, body: { ok: checked.every(row => row.ok), checked } };
    } };
}

test('order: every enroll, then the cohort load; no commissioning step', async () => {
  const h = harness();
  assert.deepEqual(await move(plan(), h), { state: 'loaded', tenants: 2 });
  assert.deepEqual(h.calls.map(call => call[1]),
    ['/v1/migration/tenants/' + A + '/enroll', '/v1/migration/tenants/' + B + '/enroll', '/v1/migration/cohort/load']);
  assert.deepEqual(h.calls[0][2], { cohort: 'c1', hostname: 'a.example.test', legacyUpstream: 'https://legacy-a.example.test', source: 'rest:a' });
  assert.deepEqual(h.calls[1][2], { cohort: 'c1', hostname: 'b.example.test', legacyUpstream: 'https://legacy-b.example.test', activity: 'paused' });
  assert.deepEqual(h.calls.at(-1)[2], { tenants: [A, B] });
  assert.equal(require('./move').commissionMigration, undefined);
});

test('a tenant core refuses (revoked) fails the cohort load and is named', async () => {
  const h = harness({ revoked: B });
  await assert.rejects(move(plan(), h), { code: 'MOVE_LOAD_NOT_OK', detail: B });
});

test('a refused enroll stops before the load; --no-load stops after enroll', async () => {
  const refused = harness({ enrollStatus: 409 });
  await assert.rejects(move(plan(), refused), { code: 'MOVE_ENROLL_REFUSED' });
  assert.equal(refused.calls.length, 1);
  const h = harness();
  assert.deepEqual(await move(plan(), { ...h, load: false }), { state: 'enrolled', tenants: 2 });
  assert.equal(h.calls.some(call => call[1].includes('/load')), false);
});

test('the cohort file is validated before anything is called', () => {
  assert.throws(() => validate({ cohort: 'c1', tenants: [] }), { code: 'MOVE_COHORT_INVALID' });
  assert.throws(() => validate({ cohort: 'c1', tenants: [plan().tenants[0], plan().tenants[0]] }), { code: 'MOVE_COHORT_INVALID' });
  assert.throws(() => validate({ cohort: 'c 1', tenants: plan().tenants }), { code: 'MOVE_COHORT_INVALID' });
  assert.throws(() => validate({ cohort: 'c1', tenants: [{ ...plan().tenants[0], rootSecret: 'x' }] }), { code: 'MOVE_COHORT_INVALID' });
});

// httpPost against a stub admin listener on 127.0.0.1. The cohort load answers only when every tenant has loaded;
// global fetch (undici) failed any request whose headers took longer than 300 s (headersTimeout), whatever timeoutMs
// said (DEEP-COHORT a3, reproduced). `delayMs` holds the response headers; `reset` destroys the socket instead.
async function stub ({ delayMs = 0, reset = false } = {}) {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (reset) return req.socket.destroy();
      setTimeout(() => { if (!res.destroyed) res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, path: req.url })); }, delayMs);
    });
  });
  server.requestTimeout = 0;
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: 'http://127.0.0.1:' + server.address().port + '/', close: () => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); } };
}

// Proves: the POST does not go through the global fetch (the only client here with undici's 300 s headersTimeout);
// with fetch replaced by a thrower, a reply held 1.5 s comes back within timeoutMs. It does not wait 300 s itself;
// MOVE_SLOW_TEST=1 runs the 310 s case below.
test('httpPost does not use the global fetch and waits for a held reply within timeoutMs', async () => {
  const s = await stub({ delayMs: 1500 }), saved = globalThis.fetch;
  globalThis.fetch = () => { throw Object.assign(new Error('global fetch used'), { code: 'FETCH_USED' }); };
  try {
    assert.deepEqual(await httpPost(s.url, 10000)('/v1/migration/cohort/load', { tenants: [A] }),
      { status: 200, body: { ok: true, path: '/v1/migration/cohort/load' } });
  } finally { globalThis.fetch = saved; await s.close(); }
});

// Proves the reproduced case end to end: headers after 310 s (over the 300 s default) do not fail the call.
test('a reply held past 300 s does not fail early (MOVE_SLOW_TEST=1, 310 s)', { skip: process.env.MOVE_SLOW_TEST !== '1', timeout: 400000 }, async () => {
  const s = await stub({ delayMs: 310000 }), started = Date.now();
  try {
    const res = await httpPost(s.url, 360000)('/v1/migration/cohort/load', { tenants: [A] });
    assert.equal(res.status, 200);
    assert.ok(Date.now() - started >= 310000);
  } finally { await s.close(); }
});

// Proves: one timer of timeoutMs bounds the whole request; on expiry it fails MOVE_ADMIN_TIMEOUT, not later.
test('a short timeoutMs fails MOVE_ADMIN_TIMEOUT', async () => {
  const s = await stub({ delayMs: 3000 }), started = Date.now();
  try {
    await assert.rejects(httpPost(s.url, 200)('/v1/migration/cohort/load', { tenants: [A] }), { code: 'MOVE_ADMIN_TIMEOUT' });
    assert.ok(Date.now() - started < 2000);
  } finally { await s.close(); }
});

// Proves: a transport failure keeps its own code (here ECONNRESET), not a bare MOVE_FAILED.
test('a reset connection fails with its transport code', async () => {
  const s = await stub({ reset: true });
  try {
    await assert.rejects(httpPost(s.url, 5000)('/v1/migration/cohort/load', { tenants: [A] }), { code: 'ECONNRESET' });
  } finally { await s.close(); }
});
