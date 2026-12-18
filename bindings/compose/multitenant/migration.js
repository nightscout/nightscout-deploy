'use strict';

// The legacy move controller's deployment identity (core lib/legacy-move, deployment-settings.js
// `migration`). The admin role reads one connection, NS_MIGRATION_PG, and with it runs the move
// record, the maintenance windows, the connector-side evaluator work and the cohort history load
// (`nightscout load`, core lib/legacy-move loaderOf). Seeded with every project: one password under
// <credentials>/migration/migration and one login (config.js LOGINS), a member of nightscout_migration;
// provisioning creates it (bootstrap.js ensureDatabase). Restore authority is per deployment and operator
// role (core C6(5)).
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const NAME = 'migration';
const VALUE = /^[a-f0-9]{64}$/;
const fail = code => Object.assign(new Error(code), { code });

const directory = credentials => path.join(credentials, NAME);
function seed (credentials) {
  fs.mkdirSync(directory(credentials), { mode: 0o700 });
  fs.writeFileSync(path.join(directory(credentials), NAME), crypto.randomBytes(32).toString('hex') + '\n', { mode: 0o600, flag: 'wx' });
}
// null when not seeded.
function read (credentials) {
  const file = path.join(directory(credentials), NAME);
  if (!fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, 'utf8').trim();
  if (!VALUE.test(text)) throw fail('SEEDED_MIGRATION_CREDENTIAL_INVALID');
  return text;
}

// The admin role document's migration connection; null when not seeded.
function render ({ output, credentials, postgres, write }) {
  const password = read(credentials), file = path.join(output, 'admin', 'ns_migration_pg');
  if (!password) { fs.rmSync(file, { force: true }); return null; }
  write(file, require('./config').loginURL(NAME, password, postgres) + '\n');
  return 1;
}

module.exports = { NAME, directory, seed, read, render };
