'use strict';
// The cohort move command (move.js, core C6(3) and C6(5)): enroll each tenant, then load. No granting
// step: restore authority is per deployment and operator role. Injected HTTP; no listener or database.
const test = require('node:test'), assert = require('node:assert/strict');
const { move, validate } = require('./move');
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
