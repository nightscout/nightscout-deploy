#!/usr/bin/env node
'use strict';

// Materialize only the credentials each role may read. The platform supplies
// the ordinary settings in its container environment. The standalone UI and
// lab/operator programs still consume their own configuration formats.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const fail = code => Object.assign(new Error(code), { code });

function input (env = process.env) {
  const absolute = value => /^\/[\w/.-]+$/.test(value || '');
  if (!absolute(env.NS_CREDENTIALS_DIR) || !absolute(env.NS_RENDER_OUTPUT)) throw fail('RENDER_PATHS_REQUIRED');
  const vault = new URL(env.VAULT_ADDR || 'https://vault:8200');
  if (vault.protocol !== 'https:' || vault.username || vault.password || vault.pathname !== '/' || vault.search || vault.hash) throw fail('RENDER_VAULT_HTTPS_REQUIRED');
  const port = Number(env.NS_POSTGRES_PORT || 5432);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw fail('RENDER_POSTGRES_ADDRESS_INVALID');
  const postgres = { host: env.NS_POSTGRES_HOST || 'postgres', port, database: env.NS_POSTGRES_DATABASE || 'nightscout_compose_test' };
  if (!/^[a-z0-9.-]{1,253}$/.test(postgres.host) || postgres.database !== 'nightscout_compose_test') throw fail('RENDER_POSTGRES_ADDRESS_INVALID');
  if (env.NS_SOURCE_COMMIT !== undefined && !/^[a-f0-9]{40}$/.test(env.NS_SOURCE_COMMIT)) throw fail('RENDER_SOURCE_IDENTITY_INVALID');
  return { credentials: path.resolve(env.NS_CREDENTIALS_DIR), output: path.resolve(env.NS_RENDER_OUTPUT), vault, postgres,
    useAgent: !!env.NS_API_VAULT_TOKEN_FILE, sourceCommit: env.NS_SOURCE_COMMIT };
}

// Replace one private file whole: written beside the target and renamed, 0600 in a 0700 directory.
function write (file, bytes) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = path.join(path.dirname(file), '.render-' + crypto.randomBytes(8).toString('hex'));
  try { fs.writeFileSync(temporary, bytes, { mode: 0o600, flag: 'wx' }); fs.renameSync(temporary, file); }
  finally { fs.rmSync(temporary, { force: true }); }
}
// Private inputs for the standalone clients.
const json = (file, value, compact = true) => write(file, (compact ? JSON.stringify(value) : JSON.stringify(value, null, 2)) + '\n');
const token = (file, value) => write(file, value + '\n');

// The connection secrets each role reads (core docs/multitenant-settings.md). Every one of a role's secrets
// carries that role's one login (config.js LOGINS); the migration connection is rendered by migration.js.
const connections = {
  api: ['NS_API_PG', 'NS_READINESS_PG', 'NS_API_ROOT_WRITER_PG', 'NS_ALARM_PG', 'NS_DISPLAY_PG', 'NS_LIFETIME_PG'],
  realtime: ['NS_REALTIME_PG', 'NS_DISPLAY_PG', 'NS_LIFETIME_PG'],
  evaluator: ['NS_EVALUATOR_PG', 'NS_OUTBOX_PG', 'NS_SUPPRESSION_PG', 'NS_ACTIVITY_PG', 'NS_DISPLAY_PG', 'NS_LIFETIME_PG'],
  'tenant-admin': ['NS_OWNER_WRITER_PG', 'NS_OWNER_READER_PG', 'NS_OWNER_CREDENTIALS_PG', 'NS_OWNER_SETTINGS_PG', 'NS_LIFETIME_PG'],
  admin: ['NS_PROVISIONER_PG', 'NS_OWNERSHIP_PG', 'NS_CONNECTOR_SOURCES_PG', 'NS_MANAGEMENT_SESSIONS_PG'],
};

function render ({ output, credentials, postgres, useAgent, sourceCommit }) {
  const plan = require('./config');
  const seeded = require('./credentials').read(credentials);
  const roleURLs = require('./credentials').urls(seeded.postgres, postgres);
  const tokens = seeded.vault;
  const signing = useAgent ? null : require('./credentials').signing(credentials);
  const replicas = require('./replicas'), workers = require('./evaluator-workers'), realtime = require('./realtime-workers');
  const apis = replicas.instances(replicas.count());
  const services = {
    api: apis.map(instance => instance.service), evaluator: workers.services(workers.selection()),
    realtime: realtime.services(realtime.selection()).filter(name => name !== 'socket-edge'), 'tenant-admin': ['tenant-admin'], admin: ['admin']
  };
  for (const [role, instances] of Object.entries(services)) {
    for (const name of instances) {
      const dir = path.join(output, name);
      for (const setting of connections[role]) token(path.join(dir, setting.toLowerCase()), roleURLs[role.replace('-', '_')]);
      // With the Vault Agent (Kubernetes) the api reads its token from the Agent's sink, not from
      // this document. On Kubernetes the signing secret is one Secret (ns-signing-secret) mounted
      // into api, admin and tenant-admin, so no role document carries a copy.
      const signingFile = path.join(dir, 'signing-secret');
      if (role === 'api') {
        if (useAgent) fs.rmSync(path.join(dir, 'vault-token'), { force: true });
        else token(path.join(dir, 'vault-token'), tokens.api);
      }
      if (role === 'tenant-admin') token(path.join(dir, 'vault-token'), tokens['owner-credentials']);
      if (role === 'admin') token(path.join(dir, 'vault-token'), tokens.provisioner);
      if (['api', 'tenant-admin', 'admin'].includes(role)) {
        if (useAgent) fs.rmSync(signingFile, { force: true });
        else token(signingFile, signing);
      }
      // A seeded project may have been rendered by the earlier JSON binding; management sessions
      // no longer sign through Vault (decision deployment-signing-secret).
      for (const retired of ['env.json', 'config.json', 'operation.json', 'evaluator-metadata.json', 'management-vault-token']) fs.rmSync(path.join(dir, retired), { force: true });
    }
  }
  json(path.join(output, 'ui', 'config.json'), { version: 2, registry: { connectionEnv: 'NS_UI_REGISTRY_PG', refreshMs: 2000 }, theme: 'default' });
  // The registry login as a secret file (core reads <NS_SECRETS_DIR>/ns_ui_registry_pg); no preloader. A project
  // rendered earlier carried it in ui/env.json.
  token(path.join(output, 'ui', 'ns_ui_registry_pg'), roleURLs.ui);
  fs.rmSync(path.join(output, 'ui', 'env.json'), { force: true });
  const apiOrigin = apis.length > 1 ? 'http://api-internal:1337' : 'http://api:1337';
  json(path.join(output, 'primer', 'config.json'), { version: 1, adminOrigin: 'http://admin:1342', apiOrigin, ownerConsumer: 'compose-owner' }, false);
  json(path.join(output, 'ops', 'config.json'), { version: 3, drainTimeoutMs: 10000,
    apiOrigin, nativeSelection: plan.nativeSelection().binding }, false);
  json(path.join(output, 'ops', 'env.json'), { NS_OPERATOR_PG: roleURLs.operator, NS_AUTH_AUDIT_PG: roleURLs.api, ...(sourceCommit ? { NS_SOURCE_COMMIT: sourceCommit } : {}) }, false);
  token(path.join(output, 'ops', 'vault-token'), tokens.api);
  // vcpool (off unless seeded with NS_VCPOOL=1): its own role document, nothing otherwise.
  const vcpool = require('./vcpool').render({ output, credentials, postgres, write });
  require('./migration').render({ output, credentials, postgres, write });
  // The device-status seal job's own document (seal.js): two logins, read by no other role.
  require('./seal').render({ output, credentials, postgres, write });
  return { state: 'credentials-rendered', roles: Object.values(services).flat().length + (vcpool ? 1 : 0) };
}

if (require.main === module) {
  try { process.umask(0o077); console.log(JSON.stringify(render(input()))); }
  catch (error) { console.error(JSON.stringify(require('./bootstrap').report(error))); process.exitCode = 1; }
}
module.exports = { input, connections, render, write };
