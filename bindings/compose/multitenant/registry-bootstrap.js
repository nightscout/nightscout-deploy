'use strict';

// Vault infrastructure only. Tenant rows and keys are provisioned later through the admin REST
// API. The role tokens carry the ids seeded before apply (credentials.js), so the documents
// rendered before apply already name them; nothing is written back for a role to read.
//
// Fresh seed and every later start alike (bootstrap.js converge): the Transit mount is enabled when missing, every
// policy is written (an unchanged body changes nothing), and a role token is created only when it is missing, so a
// start never reissues a running role's token.
const fail = code => Object.assign(new Error(code), { code });
async function ensure ({ request, rootToken, tokens }) {
  const { MOUNT, policy } = require('./config');
  const mounts = await request('sys/mounts', undefined, rootToken), mount = (mounts.data || mounts)[MOUNT + '/'];
  if (!mount) await request('sys/mounts/' + MOUNT, { type: 'transit' }, rootToken);
  else if (mount.type !== 'transit') throw fail('BOOTSTRAP_VAULT_MOUNT_CHANGED');
  const rule = (route, caps) => 'path "' + MOUNT + '/' + route + '" { capabilities = [' + caps.map(cap => '"' + cap + '"').join(',') + '] }';
  // Vault holds per tenant only the data key (decision deployment-signing-secret): every tenant
  // token-signing key is derived in process from the deployment signing secret, so no role holds
  // a Transit sign, HMAC or verify capability and provisioning manages only tenant-data-* keys.
  // The deployment signing secret never enters Vault: it reaches the issuing roles as one mounted
  // file (Compose: the seeded file in each role document; Kubernetes: Secret ns-signing-secret).
  const policies = {
    api: [rule('decrypt/tenant-data-*', ['update'])],
    'owner-credentials': [rule('decrypt/tenant-data-*', ['update'])],
    // delete (with update on keys/<name>/config, which this path glob covers): a confirmed tenant
    // deletion destroys the tenant's data key (decision tenant-deletion-irreversible).
    provisioner: [rule('keys/tenant-data-*', ['create', 'read', 'update', 'delete']), rule('encrypt/tenant-data-*', ['update'])],
  };
  for (const [name, rules] of Object.entries(policies)) {
    await request('sys/policies/acl/' + policy(name), { policy: rules.join('\n') }, rootToken);
    await ensureToken({ request, rootToken, id: tokens[name], policy: policy(name) });
  }
  return { state: 'synthetic-infrastructure-ready' };
}
// A root caller may choose the token id (Vault auth/token/create `id`). Vault refuses the lookup of an unknown id
// (BOOTSTRAP_VAULT_REFUSED); any other failure stops the bootstrap. True when the token was created.
async function ensureToken ({ request, rootToken, id, policy }) {
  try {
    await request('auth/token/lookup', { token: id }, rootToken);
    return false;
  } catch (error) {
    if (error.code !== 'BOOTSTRAP_VAULT_REFUSED') throw error;
  }
  await request('auth/token/create', { id, policies: [policy], no_default_policy: true, renewable: true, ttl: '24h' }, rootToken);
  return true;
}
module.exports = { ensure, ensureToken };
