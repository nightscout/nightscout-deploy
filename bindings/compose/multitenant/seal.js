'use strict';

// The device-status seal job's two logins (core contract C6(3), "device-status seal job", ruled
// 2026-12-01; the job itself is core scripts/seal-devicestatus.js, C1(3)). Neither is a serving role
// and neither is in the layout's role list, so no serving grant, readiness list or lifetime grant
// names them. Only the seal job (Compose: the devicestatus-seal service; Kubernetes: the
// devicestatus-seal CronJob) holds their credentials.
//
//   <prefix>_seal_owner     LOGIN, a member of the device-status owner role <prefix>_devicestatus_owner only (core
//                           C6(3) as amended 2026-12-01; bootstrap.js migrate hands every device-status table, view,
//                           day partition and function to that role), and nothing granted to the login itself. It runs
//                           the day-partition DDL (CREATE, ATTACH, DETACH, DROP) and the emptiness and due reads that
//                           precede them, and hands each new day partition to the device-status owner (core
//                           seal-devicestatus.js; ALTER ... OWNER needs SET on that role). The device-status owner also
//                           reads the storage-keys map (tenant_id, tenant_key) for the due list. A deployment provisioned
//                           with the earlier membership in the table-owner role <prefix>_owner loses it here.
//                           NS_DEVICESTATUS_SEAL_OWNER_URI.
//   <prefix>_seal_operator  LOGIN, tenant-bound: the device-status serving grants and the one lifecycle read
//                           the generation fence needs (a tenant's window row). It
//                           folds days under the tenant's seal lock. NS_DEVICESTATUS_SEAL_URI.
//
// Seeded layout (one Secret, ns-credentials-seal on Kubernetes): <dir>/seal/seal_owner, <dir>/seal/seal_operator.
// The role document is <output>/seal/{ns_devicestatus_seal_uri,ns_devicestatus_seal_owner_uri}.
// Table ownership is the whole of the owner login's authority; whether it also needs BYPASSRLS is measured
// by seal.integration.test.js and recorded in SEAL_OWNER_ATTRIBUTES below.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const KINDS = Object.freeze(['seal_owner', 'seal_operator']);
const VALUE = /^[a-f0-9]{64}$/;
const fail = code => Object.assign(new Error(code), { code });
// Role attributes (all other attributes are always off). Measured, PostgreSQL 16.15: the device-status tables
// FORCE row-level security and the job reads with row_security = off, so ownership alone is refused.
const SEAL_OWNER_ATTRIBUTES = Object.freeze({ bypassrls: true });

const directory = credentials => path.join(credentials, 'seal');
function write (dir) {
  fs.mkdirSync(dir, { mode: 0o700 });
  for (const kind of KINDS) fs.writeFileSync(path.join(dir, kind), crypto.randomBytes(32).toString('hex') + '\n', { mode: 0o600, flag: 'wx' });
}
function seed (credentials) {
  write(directory(credentials));
  return { seal: KINDS.length };
}
// A deployment seeded before the seal logins existed (a restored fixture) has no seal directory: add it, once.
// Idempotent: a complete seed is validated and left alone (no password changes); a partial one is refused by read().
// Made beside its final name and renamed into place, so a reader never sees half of it; a lost race keeps the winner's.
function addSeed (credentials) {
  if (read(credentials)) return { seal: 'present' };
  const staging = path.join(credentials, '.seal-' + crypto.randomBytes(8).toString('hex'));
  try {
    write(staging);
    try { fs.renameSync(staging, directory(credentials)); } catch (error) { if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error; }
  } finally { fs.rmSync(staging, { recursive: true, force: true }); }
  read(credentials);
  return { seal: 'added' };
}
// null when not seeded; otherwise every value, or a refusal.
function read (credentials) {
  const dir = directory(credentials);
  if (!fs.existsSync(dir)) return null;
  return Object.fromEntries(KINDS.map(kind => {
    let text;
    try { text = fs.readFileSync(path.join(dir, kind), 'utf8').trim(); } catch { throw fail('SEEDED_SEAL_CREDENTIAL_MISSING'); }
    if (!VALUE.test(text)) throw fail('SEEDED_SEAL_CREDENTIAL_INVALID');
    return [kind, text];
  }));
}
const roles = l => Object.fromEntries(KINDS.map(kind => [kind, l.prefix + '_' + kind]));

function grants (l) {
  const q = require('./config').quote, ns = l.namespaces, r = roles(l), who = q(r.seal_operator), sql = [];
  const keys = ns.storageKeys;
  // Owner: membership in the device-status owner role only; SET for the ALTER ... OWNER of a new day partition. The
  // earlier membership in the table-owner role (deploy 6acaf67) is revoked.
  sql.push('REVOKE ' + q(l.owner) + ' FROM ' + q(r.seal_owner));
  sql.push('GRANT ' + q(l.devicestatusOwner) + ' TO ' + q(r.seal_owner) + ' WITH INHERIT TRUE, SET TRUE');
  // The due list joins hot rows to the storage-keys map (core seal-devicestatus.js dueTenants).
  sql.push('GRANT USAGE ON SCHEMA ' + q(keys) + ' TO ' + q(l.devicestatusOwner),
    'GRANT SELECT (tenant_id,tenant_key) ON ' + q(keys) + '.storage_tenant_keys TO ' + q(l.devicestatusOwner));
  // Operator: the device-status serving grants as the api holds them (core insertionGrants, serving mode) ...
  sql.push('GRANT USAGE ON SCHEMA ' + q(ns.devicestatus) + ' TO ' + who, 'GRANT USAGE ON SCHEMA ' + q(keys) + ' TO ' + who);
  sql.push(...require('../../lib/server/ordinary-deployment-grants').insertionGrants({ namespace: ns.devicestatus, domain: 'devicestatus',
    role: r.seal_operator, storageKeysNamespace: keys }));
  // ... and the one lifecycle read the generation fence makes: a tenant's window row (lock key, phase, generation), so a
  // suspended tenant is skipped. Measured (PostgreSQL 16.15): nothing else in the lifecycle schema is read or written by
  // a seal run; the operations, restore-authority, recommission and backend-birth grants of a restore operator are not held.
  sql.push('GRANT USAGE ON SCHEMA ' + q(ns.control) + ' TO ' + who,
    'GRANT SELECT ON ' + q(ns.control) + '.tenant_lifecycle_windows TO ' + who);
  return sql;
}

// The role documents the job reads; null when not seeded.
function render ({ output, credentials, l, postgres, write }) {
  const seeded = read(credentials), dir = path.join(output, 'seal');
  if (!seeded) { fs.rmSync(dir, { recursive: true, force: true }); return null; }
  const r = roles(l), url = (role, password) => {
    const u = new URL('postgres://' + postgres.host + ':' + postgres.port + '/' + encodeURIComponent(postgres.database));
    u.username = role; u.password = password; return u.toString();
  };
  write(path.join(dir, 'ns_devicestatus_seal_uri'), url(r.seal_operator, seeded.seal_operator) + '\n');
  write(path.join(dir, 'ns_devicestatus_seal_owner_uri'), url(r.seal_owner, seeded.seal_owner) + '\n');
  return 2;
}

// Fresh and existing paths alike; idempotent; not seeded: a no-op. Passwords are hex only (read()), so a
// literal cannot leave its quotes.
async function ensure ({ admin, l, credentials }) {
  const seeded = read(credentials);
  if (!seeded) return { seal: 'not-seeded' };
  const q = require('./config').quote, r = roles(l);
  for (const kind of KINDS) {
    const attributes = (kind === 'seal_owner' && SEAL_OWNER_ATTRIBUTES.bypassrls ? 'BYPASSRLS' : 'NOBYPASSRLS') + ' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION';
    if (!(await admin.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [r[kind]])).rowCount) {
      await admin.query('CREATE ROLE ' + q(r[kind]) + ' LOGIN ' + attributes + " PASSWORD '" + seeded[kind] + "'");
    }
  }
  for (const sql of grants(l)) await admin.query(sql);
  return { seal: 'ready' };
}

module.exports = { KINDS, SEAL_OWNER_ATTRIBUTES, directory, seed, addSeed, read, roles, grants, render, ensure };

// `node seal.js add-seed <credentials dir>`: for a deployment restored from before the seal logins (demo.sh bootstrap and up,
// beside credentials.js add-owner-settings). Changes nothing else.
if (require.main === module) {
  try {
    if (process.argv[2] !== 'add-seed' || process.argv.length !== 4) throw fail('SEAL_USAGE');
    process.umask(0o077);
    console.log(JSON.stringify({ state: 'seal-seed', ...addSeed(path.resolve(process.argv[3])) }));
  } catch (error) {
    console.error(JSON.stringify({ error: /^[A-Z0-9_]{1,80}$/.test(error?.code || '') ? error.code : 'SEAL_SEED_FAILED' }));
    process.exitCode = 1;
  }
}
