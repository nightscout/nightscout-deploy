'use strict';

// Offline test of ops/vault-kubernetes-auth.js against a recorded fake Vault (global fetch).
// Synthetic state only.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { input, provision } = require('../ops/vault-kubernetes-auth');

function state () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-k8s-auth-'));
  const put = (file, value) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true, mode: 0o700 }); fs.writeFileSync(path.join(dir, file), JSON.stringify(value), { mode: 0o600 }); };
  put('bootstrap/complete.json', { version: 2 });
  put('bootstrap/vault-init.json', { root_token: 'synthetic-root-token' });
  put('bootstrap/layout.json', { prefix: 'nsdemo', mount: 'nsdemo_transit' });
  return dir;
}
function fakeVault ({ missingPolicy = false, apiPolicy = 'path "nsdemo_transit/decrypt/tenant-data-*" { capabilities = ["update"] }' } = {}) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const resource = new URL(url).pathname.replace(/^\/v1\//, '');
    calls.push({ resource, method: init.method, body: init.body ? JSON.parse(init.body) : undefined });
    if (resource === 'sys/policies/acl/nsdemo_api' && init.method === 'GET') {
      if (missingPolicy) return new Response('{}', { status: 404 });
      return new Response(JSON.stringify({ data: { policy: apiPolicy } }), { status: 200 });
    }
    return new Response(null, { status: 204 });
  };
  return calls;
}
const options = output => input({ NS_VAULT_K8S_AUTH: '1', NS_BOOTSTRAP_OUTPUT: output, NS_VAULT_K8S_NAMESPACE: 'nightscout-preview',
  NS_VAULT_K8S_SERVICE_ACCOUNT: 'ns-cohort', NS_VAULT_K8S_AUDIENCE: 'vault', VAULT_ADDR: 'https://vault:8200' });

test('binds the deployment role to the cohort service account with the api policy and writes no role document', async () => {
  const dir = state(), calls = fakeVault();
  const before = fs.readdirSync(dir).sort();
  const result = await provision(options(dir));
  assert.strictEqual(result.method, 'kubernetes');
  assert.ok(!calls.some(c => /approle/.test(c.resource)), 'no AppRole material');
  assert.deepStrictEqual(calls.find(c => c.resource === 'sys/auth/kubernetes').body, { type: 'kubernetes' });
  const role = calls.find(c => c.resource === 'auth/kubernetes/role/nsdemo_vault_agent').body;
  assert.deepStrictEqual([role.bound_service_account_names, role.bound_service_account_namespaces, role.audience, role.token_policies],
    [['ns-cohort'], ['nightscout-preview'], 'vault', ['nsdemo_vault_agent']]);
  const policy = calls.find(c => c.resource === 'sys/policies/acl/nsdemo_vault_agent').body.policy;
  assert.match(policy, /decrypt\/tenant-data-\*/); assert.match(policy, /renew-self/);
  // The signing secret is not in Vault (decision deployment-signing-secret): no KV path, no write.
  assert.doesNotMatch(policy, /_kv\/|signing/);
  assert.ok(!calls.some(c => c.resource.startsWith('nsdemo_kv')), 'the auth step writes no secret');
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), [...before, 'vault-agent'].sort(), 'only its own completion record');
  assert.strictEqual(fs.statSync(path.join(dir, 'vault-agent/complete.json')).mode & 0o777, 0o600);
  assert.deepStrictEqual(await provision(options(dir)), { state: 'existing-vault-agent-provisioned' });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a restored copy from another namespace rebinds the role to this namespace', async () => {
  const dir = state();
  fakeVault();
  await provision(options(dir));
  const calls = fakeVault();
  const moved = input({ NS_VAULT_K8S_AUTH: '1', NS_BOOTSTRAP_OUTPUT: dir, NS_VAULT_K8S_NAMESPACE: 'nightscout-restored',
    NS_VAULT_K8S_SERVICE_ACCOUNT: 'ns-cohort', NS_VAULT_K8S_AUDIENCE: 'vault', VAULT_ADDR: 'https://vault:8200' });
  assert.strictEqual((await provision(moved)).state, 'vault-agent-rebound');
  const role = calls.find(c => c.resource === 'auth/kubernetes/role/nsdemo_vault_agent').body;
  assert.deepStrictEqual(role.bound_service_account_namespaces, ['nightscout-restored']);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'vault-agent/complete.json'), 'utf8')).namespace, 'nightscout-restored');
  assert.strictEqual(fs.statSync(path.join(dir, 'vault-agent/complete.json')).mode & 0o777, 0o600);
  assert.deepStrictEqual(await provision(moved), { state: 'existing-vault-agent-provisioned' });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a later start rewrites the agent policy from the api policy bootstrap converged, and changes nothing else', async () => {
  const dir = state();
  fakeVault();
  await provision(options(dir));
  const changed = 'path "nsdemo_transit/decrypt/tenant-data-*" { capabilities = ["update"] }\n# converged';
  const calls = fakeVault({ apiPolicy: changed });
  assert.deepStrictEqual(await provision(options(dir)), { state: 'existing-vault-agent-provisioned' });
  const writes = calls.filter(c => c.method !== 'GET');
  assert.deepStrictEqual(writes.map(c => c.resource), ['sys/policies/acl/nsdemo_vault_agent']);
  assert.ok(writes[0].body.policy.startsWith(changed + '\n'), 'built from the current api policy');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a missing api policy refuses before any auth change', async () => {
  const dir = state(), calls = fakeVault({ missingPolicy: true });
  await assert.rejects(provision(options(dir)), { code: 'VAULT_K8S_AUTH_VAULT_REFUSED' });
  assert.ok(!calls.some(c => c.resource.startsWith('sys/auth') || c.resource.startsWith('auth/')));
  assert.ok(!fs.existsSync(path.join(dir, 'vault-agent/complete.json')));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('input refuses plain http and a bad service-account name', () => {
  assert.throws(() => input({ NS_VAULT_K8S_AUTH: '1', NS_BOOTSTRAP_OUTPUT: '/state', NS_VAULT_K8S_NAMESPACE: 'n', NS_VAULT_K8S_SERVICE_ACCOUNT: 's', VAULT_ADDR: 'http://vault:8200' }), { code: 'BOOTSTRAP_VAULT_HTTPS_REQUIRED' });
  assert.throws(() => input({ NS_VAULT_K8S_AUTH: '1', NS_BOOTSTRAP_OUTPUT: '/state', NS_VAULT_K8S_NAMESPACE: 'n', NS_VAULT_K8S_SERVICE_ACCOUNT: 'Bad_Name' }), { code: 'VAULT_K8S_BINDING_INVALID' });
});
