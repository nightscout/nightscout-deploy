'use strict';

// The device-status seal job's two logins (core contract C6(3), "device-status seal job"; the job itself is core
// scripts/seal-devicestatus.js, C1(3)). Only the seal job (Compose: the devicestatus-seal service; Kubernetes: the
// devicestatus-seal CronJob) holds their credentials. Both are plain logins (config.js LOGINS), each a member of one
// group role of core's baseline; provisioning creates them (bootstrap.js ensureDatabase).
//
//   seal_owner     member of nightscout_seal_owner. Core's job sets that role itself for the day-partition DDL
//                  (CREATE, ATTACH, DETACH, DROP) and the cross-tenant due reads. NS_DEVICESTATUS_SEAL_OWNER_URI.
//   seal_operator  member of nightscout_seal_operator: tenant-bound, folds days under the tenant's seal lock.
//                  NS_DEVICESTATUS_SEAL_URI.
//
// Seeded layout (one Secret, ns-credentials-seal on Kubernetes): <dir>/seal/seal_owner, <dir>/seal/seal_operator.
// The role document is <output>/seal/{ns_devicestatus_seal_uri,ns_devicestatus_seal_owner_uri}.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const KINDS = Object.freeze(['seal_owner', 'seal_operator']);
const VALUE = /^[a-f0-9]{64}$/;
const fail = code => Object.assign(new Error(code), { code });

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

// The role documents the job reads; null when not seeded.
function render ({ output, credentials, postgres, write }) {
  const seeded = read(credentials), dir = path.join(output, 'seal');
  if (!seeded) { fs.rmSync(dir, { recursive: true, force: true }); return null; }
  const { loginURL } = require('./config');
  write(path.join(dir, 'ns_devicestatus_seal_uri'), loginURL('seal_operator', seeded.seal_operator, postgres) + '\n');
  write(path.join(dir, 'ns_devicestatus_seal_owner_uri'), loginURL('seal_owner', seeded.seal_owner, postgres) + '\n');
  return 2;
}

module.exports = { KINDS, directory, seed, addSeed, read, render };

// `node seal.js add-seed <credentials dir>`: for a deployment restored from before the seal logins (demo.sh bootstrap and up,
// before the Compose services start). Changes nothing else.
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
