#!/usr/bin/env node
'use strict';

// Kubernetes counterpart of ../../compose/vault-agent/vault-agent-bootstrap.js. Runs in the
// application image as the last step of the provision Job, after bootstrap.js, with the Job's own
// state at /state (Vault initialization custody). It never prints a credential and
// writes no role document: the api documents were rendered before apply with the Agent sink as
// their token file (ops/render-documents.cjs, decision provisioning-secrets-in).
//
// Policy: the api's serving policy plus the Agent's renew-self and lookup-self. The login is
// Kubernetes auth bound to the cohort's service account and namespace, with a projected token of a
// dedicated audience (decision vault-agent-sidecar). No AppRole material is created or written.
// Every other role that calls Vault (NS_VAULT_K8S_ROLES, a comma list of role:serviceAccount:policy,
// rendered by the binding) gets the same: its own Kubernetes auth role nightscout_vault_agent_<role>,
// bound to its own service account, whose policy is the named policy as bootstrap wrote it for that
// role's token plus renew-self and lookup-self. Each role then renews through its own Agent; the 24 h
// role tokens bootstrap creates are no longer read.
//
//   provision  enable kubernetes auth, configure it against the in-cluster API, write the policies,
//              create the roles, record completion
const fs = require('node:fs'), path = require('node:path');
const fail = code => Object.assign(new Error(code), { code });
const DURATION = /^[1-9][0-9]{0,5}[smh]$/;
const NAME = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const SINK = '/run/ns-vault/token';
const POLICY = /^nightscout_[a-z0-9_-]{1,64}$/;
const agentName = role => 'nightscout_vault_agent_' + role.replace(/-/g, '_');
function roles (value = '') {
  const rows = value ? value.split(',').map(row => row.split(':')) : [];
  if (rows.some(row => row.length !== 3 || !NAME.test(row[0]) || row[0] === 'api' || !NAME.test(row[1]) || !POLICY.test(row[2])) ||
      new Set(rows.map(row => row[0])).size !== rows.length) throw fail('VAULT_K8S_BINDING_INVALID');
  return rows.map(([role, serviceAccount, policy]) => ({ role, serviceAccount, source: policy })).sort((a, b) => a.role.localeCompare(b.role));
}
function input (env = process.env) {
  if (env.NS_VAULT_K8S_AUTH !== '1' || !/^\/[\w/.-]+$/.test(env.NS_BOOTSTRAP_OUTPUT || '')) throw fail('EXPLICIT_VAULT_K8S_AUTH_REQUIRED');
  const vault = new URL(env.VAULT_ADDR || 'https://vault:8200');
  if (vault.protocol !== 'https:' || vault.username || vault.password || vault.pathname !== '/' || vault.search || vault.hash) throw fail('BOOTSTRAP_VAULT_HTTPS_REQUIRED');
  const ttl = env.NS_VAULT_AGENT_TOKEN_TTL || '1h', maxTtl = env.NS_VAULT_AGENT_TOKEN_MAX_TTL || '24h';
  if (!DURATION.test(ttl) || !DURATION.test(maxTtl)) throw fail('VAULT_AGENT_TTL_INVALID');
  const namespace = env.NS_VAULT_K8S_NAMESPACE, serviceAccount = env.NS_VAULT_K8S_SERVICE_ACCOUNT, audience = env.NS_VAULT_K8S_AUDIENCE || 'vault';
  if (!NAME.test(namespace || '') || !NAME.test(serviceAccount || '') || !NAME.test(audience)) throw fail('VAULT_K8S_BINDING_INVALID');
  return { vault, output: path.resolve(env.NS_BOOTSTRAP_OUTPUT), ttl, maxTtl, namespace, serviceAccount, audience, roles: roles(env.NS_VAULT_K8S_ROLES) };
}

function readPrivateJson (file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077)) throw fail('VAULT_AGENT_PRIVATE_FILE_REQUIRED');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
function writePrivate (file, value, { flag = 'wx' } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, value, { mode: 0o600, flag });
  fs.chmodSync(file, 0o600);
}

async function provision ({ vault, output, ttl, maxTtl, namespace, serviceAccount, audience, roles = [] }) {
  const bootstrapDir = path.join(output, 'bootstrap'), agentDir = path.join(output, 'vault-agent');
  if (!fs.existsSync(path.join(bootstrapDir, 'complete.json'))) throw fail('IMPORTED_BOOTSTRAP_INCOMPLETE');
  const completeFile = path.join(agentDir, 'complete.json');
  // A restored fixture copy carries the source namespace's binding; rebind it to this one.
  const prior = fs.existsSync(completeFile) ? readPrivateJson(completeFile) : null;
  const rootToken = readPrivateJson(path.join(bootstrapDir, 'vault-init.json')).root_token;
  if (typeof rootToken !== 'string' || !rootToken) throw fail('IMPORTED_BOOTSTRAP_STATE_INVALID');
  // Same role and policy names as the Compose step (vault-agent-bootstrap.js ROLE); agent.hcl names the role.
  const roleName = 'nightscout_vault_agent', policyName = 'nightscout_vault_agent';
  async function request (resource, body, method = body === undefined ? 'GET' : 'POST', { accept = [] } = {}) {
    const response = await fetch(vault.origin + '/v1/' + resource, { method, headers: { 'Content-Type': 'application/json', 'X-Vault-Token': rootToken },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: 'manual', signal: AbortSignal.timeout(10000) });
    if (!response.ok && !accept.includes(response.status)) { await response.body?.cancel(); throw fail('VAULT_K8S_AUTH_VAULT_REFUSED'); }
    if (response.status === 204) return {};
    const text = await response.text();
    return text ? JSON.parse(text) : {};
  }
  // The api token's policy as Compose's registry-bootstrap.js writes it (config.js policy('api')).
  const policy = await request('sys/policies/acl/nightscout_api');
  if (typeof policy?.data?.policy !== 'string' || !policy.data.policy) throw fail('IMPORTED_TENANT_POLICY_MISSING');
  // The deployment signing secret is not in Vault (decision deployment-signing-secret): it is the
  // Secret ns-signing-secret, mounted into the issuing roles. The Agent renders only the token.
  const self = ['# Vault Agent token self-management', 'path "auth/token/renew-self" { capabilities = ["update"] }', 'path "auth/token/lookup-self" { capabilities = ["read"] }'];
  // Every source policy is read before any write, so a missing one changes nothing.
  const sources = [];
  for (const row of roles) {
    const found = await request('sys/policies/acl/' + row.source);
    if (typeof found?.data?.policy !== 'string' || !found.data.policy) throw fail('IMPORTED_TENANT_POLICY_MISSING');
    sources.push({ role: row.role, serviceAccount: row.serviceAccount, name: agentName(row.role), policy: found.data.policy });
  }
  // Written on every run, after bootstrap converged the policies they are built from (an unchanged body changes nothing).
  await request('sys/policies/acl/' + policyName, { policy: [policy.data.policy, ...self].join('\n') }, 'PUT');
  for (const row of sources) await request('sys/policies/acl/' + row.name, { policy: [row.policy, ...self].join('\n') }, 'PUT');
  const bound = roles.map(row => [row.role, row.serviceAccount, row.source].join(':')).join(',');
  if (prior && prior.namespace === namespace && prior.serviceAccount === serviceAccount && prior.audience === audience &&
      prior.tokenTtl === ttl && prior.tokenMaxTtl === maxTtl && (prior.roles || '') === bound) return { state: 'existing-vault-agent-provisioned' };
  // 400 "path is already in use" when a previous partial run enabled the method.
  await request('sys/auth/kubernetes', { type: 'kubernetes' }, 'POST', { accept: [400] });
  // Vault runs in the cluster: with no reviewer JWT it reviews tokens with its own service
  // account (bound to system:auth-delegator by the binding) and the in-cluster CA.
  await request('auth/kubernetes/config', { kubernetes_host: 'https://kubernetes.default.svc' });
  const binding = (name, account) => request('auth/kubernetes/role/' + name, { bound_service_account_names: [account], bound_service_account_namespaces: [namespace],
    audience, token_policies: [name], token_no_default_policy: true, token_type: 'service', token_ttl: ttl, token_max_ttl: maxTtl });
  await binding(roleName, serviceAccount);
  for (const row of sources) await binding(row.name, row.serviceAccount);
  fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  writePrivate(completeFile, JSON.stringify({ version: 1, method: 'kubernetes', role: roleName, policy: policyName, serviceAccount, namespace, audience,
    tokenTtl: ttl, tokenMaxTtl: maxTtl, sink: SINK, mode: 'registry', ...(bound ? { roles: bound } : {}) }, null, 2) + '\n', { flag: prior ? 'w' : 'wx' });
  return { state: prior ? 'vault-agent-rebound' : 'vault-agent-provisioned', method: 'kubernetes', role: roleName, policy: policyName, sink: SINK,
    ...(sources.length ? { roles: sources.map(row => row.name) } : {}) };
}

if (require.main === module) {
  Promise.resolve().then(() => process.argv[2] === 'provision' ? provision(input()) : Promise.reject(fail('USAGE_PROVISION')))
    .then(result => process.stdout.write(JSON.stringify(result) + '\n'))
    .catch(error => { process.stderr.write(JSON.stringify({ error: /^[A-Z0-9_]{1,80}$/.test(error?.code || '') ? error.code : 'VAULT_K8S_AUTH_FAILED' }) + '\n'); process.exitCode = 1; });
}
module.exports = { input, provision };
