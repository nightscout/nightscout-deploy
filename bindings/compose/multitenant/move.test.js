'use strict';
// The cohort move command (move.js, core C6(3)): enroll each tenant, one commission call for the
// cohort, then load. Injected HTTP and commission; no listener or database.
const test = require('node:test'), assert = require('node:assert/strict');
const { move, validate } = require('./move');
const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
const plan = () => ({ cohort: 'c1', tenants: [
  { tenant: A, hostname: 'a.example.test', legacyUpstream: 'https://legacy-a.example.test', source: 'rest:a' },
  { tenant: B, hostname: 'b.example.test', legacyUpstream: 'https://legacy-b.example.test', activity: 'paused' }] });
function harness ({ revoked, enrollStatus = 200 } = {}) {
  const calls = [];
  return { calls,
    post: async (path, body) => { calls.push(['post', path, body]); return path.endsWith('/enroll') ? { status: enrollStatus, body: { ok: enrollStatus === 200 } } : { status: 200, body: { ok: true, checked: [] } }; },
    commission: async tenants => {
      calls.push(['commission', tenants]);
      if (revoked && tenants.includes(revoked)) throw Object.assign(new Error('RESTORE_COMMISSION_REVOKED'), { code: 'RESTORE_COMMISSION_REVOKED' });
      return { state: 'synthetic-restore-authority-commissioned', tenants: tenants.length };
    } };
}

test('order: every enroll, then one commission call for the whole cohort, then the cohort load', async () => {
  const h = harness();
  assert.deepEqual(await move(plan(), h), { state: 'loaded', tenants: 2, commissioned: { state: 'synthetic-restore-authority-commissioned', tenants: 2 } });
  assert.deepEqual(h.calls.map(call => call[0] === 'post' ? call[1] : 'commission'),
    ['/v1/migration/tenants/' + A + '/enroll', '/v1/migration/tenants/' + B + '/enroll', 'commission', '/v1/migration/cohort/load']);
  assert.deepEqual(h.calls[0][2], { cohort: 'c1', hostname: 'a.example.test', legacyUpstream: 'https://legacy-a.example.test', source: 'rest:a' });
  assert.deepEqual(h.calls[1][2], { cohort: 'c1', hostname: 'b.example.test', legacyUpstream: 'https://legacy-b.example.test', activity: 'paused' });
  // No per-tenant commissioning: one call carrying the cohort.
  assert.deepEqual(h.calls.filter(call => call[0] === 'commission'), [['commission', [A, B]]]);
  assert.deepEqual(h.calls.at(-1)[2], { tenants: [A, B] });
});

test('a revoked tenant stops the cohort after enroll and before any load', async () => {
  const h = harness({ revoked: B });
  await assert.rejects(move(plan(), h), { code: 'RESTORE_COMMISSION_REVOKED' });
  assert.equal(h.calls.filter(call => call[0] === 'commission').length, 1);
  assert.equal(h.calls.some(call => call[0] === 'post' && call[1].includes('/load')), false);
});

test('a refused enroll stops before commissioning; --no-load stops after commissioning', async () => {
  const refused = harness({ enrollStatus: 409 });
  await assert.rejects(move(plan(), refused), { code: 'MOVE_ENROLL_REFUSED' });
  assert.deepEqual(refused.calls.map(call => call[0]), ['post']);
  const h = harness();
  assert.equal((await move(plan(), { ...h, load: false })).state, 'enrolled-and-commissioned');
  assert.equal(h.calls.some(call => call[0] === 'post' && call[1].includes('/load')), false);
});

test('the cohort file is validated before anything is called', () => {
  assert.throws(() => validate({ cohort: 'c1', tenants: [] }), { code: 'MOVE_COHORT_INVALID' });
  assert.throws(() => validate({ cohort: 'c1', tenants: [plan().tenants[0], plan().tenants[0]] }), { code: 'MOVE_COHORT_INVALID' });
  assert.throws(() => validate({ cohort: 'c 1', tenants: plan().tenants }), { code: 'MOVE_COHORT_INVALID' });
  assert.throws(() => validate({ cohort: 'c1', tenants: [{ ...plan().tenants[0], rootSecret: 'x' }] }), { code: 'MOVE_COHORT_INVALID' });
});
