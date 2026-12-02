'use strict';
// Vault infrastructure written by the registry bootstrap (decision deployment-signing-secret), on a fresh seed and on
// every later start. Synthetic values only; a recorded fake request function, no Vault.
const test = require('node:test');
const assert = require('node:assert');
const { ensure } = require('../registry-bootstrap');

const layout = { prefix: 'synthetic', mount: 'synthetic_transit' };
const tokens = { api: '1'.repeat(64), 'owner-credentials': '2'.repeat(64), provisioner: '3'.repeat(64) };
const refused = () => Object.assign(new Error('BOOTSTRAP_VAULT_REFUSED'), { code: 'BOOTSTRAP_VAULT_REFUSED' });
// mounts: what sys/mounts lists; present: token ids Vault already holds.
async function run ({ mounts = {}, present = [] } = {}) {
  const calls = [];
  const request = async (resource, body) => {
    calls.push({ resource, body });
    if (resource === 'sys/mounts') return { data: mounts };
    if (resource === 'auth/token/lookup' && !present.includes(body.token)) throw refused();
    return {};
  };
  await ensure({ request, rootToken: 'synthetic-root', layout, tokens });
  return calls;
}

test('policies hold only the data key; no Transit sign, HMAC or verify capability', async () => {
  const calls = await run();
  const policies = Object.fromEntries(calls.filter(c => c.resource.startsWith('sys/policies/acl/')).map(c => [c.resource.split('/').pop(), c.body.policy]));
  assert.deepStrictEqual(Object.keys(policies).sort(), ['synthetic_api', 'synthetic_owner-credentials', 'synthetic_provisioner']);
  for (const policy of Object.values(policies)) {
    assert.doesNotMatch(policy, /hmac\/|verify\/|sign\/|tenant-signing|tenant-access|tenant-management|tenant-human/);
    assert.doesNotMatch(policy, /tenant-\*/);
  }
  assert.match(policies.synthetic_provisioner, /keys\/tenant-data-\*/);
  assert.equal(calls.filter(c => c.resource === 'auth/token/create').length, 3);
});

test('the deployment signing secret never enters Vault: no KV mount, no secret write', async () => {
  const calls = await run();
  assert.deepStrictEqual(calls.filter(c => /_kv\b|_kv\/|signing/.test(c.resource)), []);
  assert.deepStrictEqual(calls.filter(c => c.resource.startsWith('sys/mounts/')).map(c => c.resource), ['sys/mounts/synthetic_transit']);
});

test('a later start writes the policies again, enables nothing present and creates only a missing token', async () => {
  const calls = await run({ mounts: { 'synthetic_transit/': { type: 'transit' } }, present: [tokens.api, tokens.provisioner] });
  assert.deepStrictEqual(calls.filter(c => c.resource.startsWith('sys/mounts/')), []);
  assert.equal(calls.filter(c => c.resource.startsWith('sys/policies/acl/')).length, 3);
  assert.deepStrictEqual(calls.filter(c => c.resource === 'auth/token/create').map(c => c.body.id), [tokens['owner-credentials']]);
});

test('a mount of another type at the Transit path is refused', async () => {
  await assert.rejects(run({ mounts: { 'synthetic_transit/': { type: 'kv' } } }), { code: 'BOOTSTRAP_VAULT_MOUNT_CHANGED' });
});

test('a lookup that fails for any other reason stops the step', async () => {
  const request = async resource => { if (resource === 'sys/mounts') return { data: {} }; if (resource === 'auth/token/lookup') throw new Error('network'); return {}; };
  await assert.rejects(ensure({ request, rootToken: 'r', layout, tokens }), /network/);
});
