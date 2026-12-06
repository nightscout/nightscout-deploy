#!/usr/bin/env node
'use strict';

// Provision step `vault-unseal-custody` (DAY2-RESILIENCE): after bootstrap.js has initialized and unsealed Vault,
// copy the unseal key, and only the key, from the Job's state (/state/bootstrap/vault-init.json, the 1-of-1 Shamir
// share) into the Secret ns-vault-unseal, which the vault Pod's unseal sidecar mounts. The root token stays on the
// provision-state claim; this step never writes it and never prints the key.
//
// The step's ServiceAccount may only `get` and `patch` that one Secret by name (no create, list or watch: RBAC cannot
// scope `create` by name), so the render creates the Secret with no data and this step patches it. It runs on every
// apply and restore, patches only when the Secret's key is absent or different, and so migrates an existing
// deployment with no operator step. A key beside Vault suits the lab; production uses a KMS, transit or an HSM
// (bindings/kubernetes/README.md, "Vault unseal").
const fs = require('node:fs');

const fail = code => Object.assign(new Error(code), { code });
const NAME = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const KEY = 'key';

function input (env = process.env) {
  const namespace = env.NS_UNSEAL_NAMESPACE, secret = env.NS_UNSEAL_OBJECT || 'ns-vault-unseal';
  if (!NAME.test(namespace || '') || !NAME.test(secret)) throw fail('VAULT_UNSEAL_CUSTODY_BINDING_INVALID');
  return {
    api: env.NS_KUBE_API || 'https://kubernetes.default.svc',
    namespace, secret,
    tokenFile: env.NS_UNSEAL_TOKEN_FILE || '/run/ns-kube/token',
    initFile: (env.NS_BOOTSTRAP_OUTPUT || '/state') + '/bootstrap/vault-init.json',
  };
}

// The unseal key: keys_base64[0] of the 1-of-1 init document. Anything else is a refusal, never a guess.
function unsealKey (initText) {
  let doc;
  try { doc = JSON.parse(initText); } catch { throw fail('VAULT_UNSEAL_CUSTODY_STATE_INVALID'); }
  const key = Array.isArray(doc.keys_base64) && doc.keys_base64.length === 1 ? doc.keys_base64[0] : null;
  if (typeof key !== 'string' || !/^[A-Za-z0-9+/=]{16,}$/.test(key)) throw fail('VAULT_UNSEAL_CUSTODY_STATE_INVALID');
  return key;
}

// deps: { fetch, readFile, write } so a test drives it without a cluster.
async function custody (opts, { fetch: doFetch = fetch, readFile = file => fs.readFileSync(file, 'utf8'), write = text => process.stdout.write(text) } = {}) {
  const key = unsealKey(readFile(opts.initFile));
  const token = readFile(opts.tokenFile).trim();
  if (!token) throw fail('VAULT_UNSEAL_CUSTODY_TOKEN_MISSING');
  const url = opts.api + '/api/v1/namespaces/' + opts.namespace + '/secrets/' + opts.secret;
  const headers = { Authorization: 'Bearer ' + token, Accept: 'application/json' };
  const got = await doFetch(url, { method: 'GET', headers, redirect: 'manual', signal: AbortSignal.timeout(15000) });
  if (got.status === 404) { await got.body?.cancel(); throw fail('VAULT_UNSEAL_SECRET_ABSENT'); }
  if (!got.ok) { await got.body?.cancel(); throw fail('VAULT_UNSEAL_SECRET_READ_REFUSED'); }
  const current = (await got.json()).data?.[KEY];
  if (current !== undefined && Buffer.from(current, 'base64').toString('utf8') === key) {
    write(JSON.stringify({ step: 'vault-unseal-custody', state: 'unchanged' }) + '\n');
    return 'unchanged';
  }
  const patched = await doFetch(url, { method: 'PATCH', headers: { ...headers, 'Content-Type': 'application/merge-patch+json' },
    body: JSON.stringify({ data: { [KEY]: Buffer.from(key, 'utf8').toString('base64') } }), redirect: 'manual', signal: AbortSignal.timeout(15000) });
  if (!patched.ok) { await patched.body?.cancel(); throw fail('VAULT_UNSEAL_SECRET_PATCH_REFUSED'); }
  await patched.body?.cancel();
  write(JSON.stringify({ step: 'vault-unseal-custody', state: current === undefined ? 'written' : 'replaced' }) + '\n');
  return current === undefined ? 'written' : 'replaced';
}

if (require.main === module) {
  custody(input()).catch(error => { process.stderr.write((error.code || 'VAULT_UNSEAL_CUSTODY_FAILED') + '\n'); process.exitCode = 1; });
}
module.exports = { custody, input, unsealKey };
