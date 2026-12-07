'use strict';
// Legacy move controller identity (migration.js): one seeded login, a member of nightscout_migration.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const migration = require('./migration'), credentials = require('./credentials'), render = require('./render');

test('without a migration seed nothing is rendered', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-mig-')), creds = path.join(dir, 'c');
  try {
    credentials.seed(creds);
    assert.equal(migration.read(creds), null);
    assert.equal(migration.render({ output: path.join(dir, 'o'), credentials: creds, postgres: {}, write: render.write }), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('with a seed: the admin document carries the migration login, and core\'s admin reader accepts it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-mig-')), creds = path.join(dir, 'c'), output = path.join(dir, 'o');
  try {
    credentials.seed(creds); migration.seed(creds);
    assert.equal(migration.render({ output, credentials: creds, postgres: { host: 'postgres', port: 5432, database: 'nightscout_compose_test' }, write: render.write }), 1);
    const url = new URL(fs.readFileSync(path.join(output, 'admin', 'ns_migration_pg'), 'utf8').trim());
    assert.equal(url.username, require('./config').LOGINS.migration);
    assert.equal(url.password, migration.read(creds));
    const settings = require('../../lib/server/serve/deployment-settings');
    const value = settings.configuration('admin', settings.withSecrets({ NS_SECRETS_DIR: path.join(output, 'admin'), NS_VAULT_ADDR: 'https://vault:8200', NS_PROVISIONER_PG: 'x', ADMIN_PORT: '1342', NS_MIGRATION_MULTITENANT_URL: 'http://api:1337' }));
    assert.equal(value.migration.connectionEnv, 'NS_MIGRATION_PG');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
