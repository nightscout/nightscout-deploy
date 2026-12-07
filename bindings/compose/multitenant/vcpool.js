'use strict';

// The vcpool role's deployment identity (core MT-CONNECTOR-REVERSE, decisions
// first-preview-no-push-provider, registry-connector-definitions). Off unless a vcpool credential
// directory was seeded (`NS_VCPOOL=1` at seed); with none, nothing here runs.
//
// Core reads three connections (lib/server/serve/deployment-settings.js SECRETS.vcpool): NS_VCPOOL_SECRETS_PG,
// NS_VCPOOL_ACTIVITY_PG and NS_VCPOOL_DEFINITIONS_PG. All three carry the one vcpool login (config.js LOGINS),
// a member of nightscout_vcpool; provisioning creates it (bootstrap.js ensureDatabase). The role also holds
// one Vault token, <NS_SECRETS_DIR>/vcpool-token, whose policy decrypts tenant data keys only.
//
// Seeded layout (flat, one Secret ns-credentials-vcpool): <dir>/vcpool/vcpool, <dir>/vcpool/vault-token.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const KINDS = Object.freeze(['vcpool']);
const TOKEN = 'vault-token';
const VALUE = /^[a-f0-9]{64}$/;
const fail = code => Object.assign(new Error(code), { code });

function directory (credentials) { return path.join(credentials, 'vcpool'); }
function seed (credentials) {
  const dir = directory(credentials);
  fs.mkdirSync(dir, { mode: 0o700 });
  for (const name of [...KINDS, TOKEN]) fs.writeFileSync(path.join(dir, name), crypto.randomBytes(32).toString('hex') + '\n', { mode: 0o600, flag: 'wx' });
  return { vcpool: KINDS.length + 1 };
}
function value (file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8').trim(); } catch { throw fail('SEEDED_VCPOOL_CREDENTIAL_MISSING'); }
  if (!VALUE.test(text)) throw fail('SEEDED_VCPOOL_CREDENTIAL_INVALID');
  return text;
}
// null when vcpool was not seeded; otherwise every value, or a refusal.
function read (credentials) {
  const dir = directory(credentials);
  if (!fs.existsSync(dir)) return null;
  return { postgres: Object.fromEntries(KINDS.map(kind => [kind, value(path.join(dir, kind))])), token: value(path.join(dir, TOKEN)) };
}

// The vcpool role document: its three connection files and its Vault token, beside the other roles'.
function render ({ output, credentials, postgres, write }) {
  const seeded = read(credentials);
  if (!seeded) { fs.rmSync(path.join(output, 'vcpool'), { recursive: true, force: true }); return null; }
  const url = require('./config').loginURL('vcpool', seeded.postgres.vcpool, postgres);
  const files = { ns_vcpool_secrets_pg: url, ns_vcpool_activity_pg: url, ns_vcpool_definitions_pg: url, 'vcpool-token': seeded.token };
  for (const [name, text] of Object.entries(files)) write(path.join(output, 'vcpool', name), text + '\n');
  return Object.keys(files).length;
}

// Bootstrap's Vault step, fresh and existing paths alike (bootstrap.js converge); a no-op without seeded vcpool
// credentials. Writes the policy and creates the token only when it is missing.
async function vault ({ credentials, request, rootToken }) {
  const seeded = read(credentials);
  if (!seeded) return { vcpool: 'not-seeded' };
  const plan = require('./config'), policy = plan.policy('vcpool');
  await request('sys/policies/acl/' + policy, { policy: 'path "' + plan.MOUNT + '/decrypt/tenant-data-*" { capabilities = ["update"] }' }, rootToken);
  const created = await require('./registry-bootstrap').ensureToken({ request, rootToken, id: seeded.token, policy });
  return { vcpool: 'ready', tokenCreated: created };
}

module.exports = { KINDS, TOKEN, directory, seed, read, render, vault };
