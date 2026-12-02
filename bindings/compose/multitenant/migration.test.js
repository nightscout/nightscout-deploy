'use strict';
// Legacy move controller identity (migration.js) and the lean lifecycle inventory (config.js).
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const migration = require('./migration'), credentials = require('./credentials'), render = require('./render');
process.env.NS_STORAGE_KEYS_NAMESPACE = 'nsdemo_storage_keys';
const plan = require('./config');

test('lean layout: the lifecycle names the logical view of each lean domain and the catalogue creates its rows table', () => {
  const l = plan.layout(), inventory = plan.lifecycle(l);
  assert.equal(l.namespaces.storageKeys, 'nsdemo_storage_keys');
  for (const kind of ['entries', 'treatments']) assert.deepEqual(inventory.catalogues.find(row => row.kind === kind).tables, [kind]);
  assert.equal(inventory.namespaces.storageKeys, 'nsdemo_storage_keys');
  require('../../lib/tenant-lifecycle').createLifecycle({ catalogues: inventory.catalogues });
});

test('without a migration seed nothing is rendered or created', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-mig-')), creds = path.join(dir, 'c');
  try {
    credentials.seed(creds);
    assert.equal(migration.read(creds), null);
    assert.equal(migration.render({ output: path.join(dir, 'o'), credentials: creds, l: plan.layout(), postgres: {}, write: render.write }), null);
    assert.deepEqual(await migration.ensure({ admin: { query: async () => { throw new Error('no query'); } }, l: plan.layout(), credentials: creds }), { migration: 'not-seeded' });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('with a seed: the admin document carries the migration login, and the grants include the controller grants', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-mig-')), creds = path.join(dir, 'c'), output = path.join(dir, 'o'), l = plan.layout();
  try {
    credentials.seed(creds); migration.seed(creds);
    assert.equal(migration.render({ output, credentials: creds, l, postgres: { host: 'postgres', port: 5432, database: 'nightscout_compose_test' }, write: render.write }), 1);
    const url = new URL(fs.readFileSync(path.join(output, 'admin', 'ns_migration_pg'), 'utf8').trim());
    assert.equal(url.username, 'nsdemo_migration');
    const sql = migration.grants(l).join('\n');
    assert.match(sql, /tenant_lifecycle_restore_authority" TO "nsdemo_migration"/);
    assert.match(sql, /GRANT UPDATE \(phase,generation,claim_id,artifact_digest\) ON "nsdemo_control"."tenant_lifecycle_windows" TO "nsdemo_migration"/);
    // Core O7 and C6(3): the recommission readiness grants are held,
    // the recommission control's tenant_activity write is not.
    assert.doesNotMatch(sql, /deletion_request_id|paused_before_deletion/);
    assert.match(sql, /GRANT INSERT \([a-z_,]+\), UPDATE \(activated\) ON "nsdemo_control"\.tenant_lifecycle_recommission TO "nsdemo_migration"/);
    assert.match(sql, /GRANT SELECT \(artifact_digest\) ON "nsdemo_control"\.tenant_lifecycle_key_retention TO "nsdemo_migration"/);
    // Core's own admin reader accepts the document.
    const settings = require('../../lib/server/serve/deployment-settings');
    const value = settings.configuration('admin', settings.withSecrets({ NS_SECRETS_DIR: path.join(output, 'admin'), NS_VAULT_ADDR: 'https://vault:8200', NS_PROVISIONER_PG: 'x', ADMIN_PORT: '1342', NS_MIGRATION_MULTITENANT_URL: 'http://api:1337' }));
    assert.equal(value.migration.namespace, 'nsdemo_migration');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the cohort history load writes as the migration login: load-mode reads and inserts and the clock floor, nothing wider (C6(3), M1)', () => {
  const l = plan.layout(), sql = migration.grants(l), load = migration.loadGrants(l), who = '"nsdemo_migration"';
  // The load set comes first in the login's grants: its revocations clear the archive schemas before anything is granted.
  assert.deepEqual(sql.slice(0, load.length), load);
  assert.equal(new Set(load).size, load.length);
  const domains = require('../../lib/tenant-archive/format').DOMAINS;
  for (const name of [...domains.map(domain => 'nsdemo_' + domain), 'nsdemo_storage_keys']) {
    for (const kind of ['TABLES', 'SEQUENCES', 'FUNCTIONS']) assert.ok(load.includes('REVOKE ALL ON ALL ' + kind + ' IN SCHEMA "' + name + '" FROM ' + who), name + ' ' + kind);
  }
  const revokes = load.filter(line => /^REVOKE/.test(line)).length;
  assert.ok(load.slice(0, revokes).every(line => /^REVOKE/.test(line)), 'revocations precede every grant');
  // Core's load-mode insertion grants for each archive domain.
  const { insertionGrants } = require('../../lib/server/ordinary-deployment-grants');
  for (const domain of domains) {
    assert.ok(load.includes('GRANT USAGE ON SCHEMA "nsdemo_' + domain + '" TO ' + who), domain);
    const granted = insertionGrants({ namespace: l.namespaces[domain], domain, role: 'nsdemo_migration', mode: 'load',
      ...(['entries', 'treatments'].includes(domain) ? { storageKeysNamespace: l.namespaces.storageKeys,
        catalogue: require('../../lib/storage/lean-storage-keys').domainCatalogue(domain) }
        : domain === 'devicestatus' ? { storageKeysNamespace: l.namespaces.storageKeys } : {}) });
    for (const line of granted) assert.ok(load.includes(line), domain + ': ' + line);
  }
  assert.ok(load.includes('GRANT USAGE ON SEQUENCE "nsdemo_devicestatus".devicestatus_rows_resend_order_seq TO ' + who));
  assert.ok(load.includes('GRANT SELECT (tenant_id,last_stamp), UPDATE (last_stamp) ON "nsdemo_clock"."tenant_write_clock" TO ' + who));
  // Inserts only: no UPDATE or DELETE on a clinical table (the seal lock's UPDATE(tenant_id) serves its FOR UPDATE row
  // lock; the clock's UPDATE(last_stamp) is the floor), no logical view, no device-status write trigger.
  const grants = load.filter(line => /^GRANT/.test(line));
  assert.deepEqual(grants.filter(line => /UPDATE/.test(line)).map(line => line.replace(/ TO .*$/, '')).sort(), [
    'GRANT SELECT (tenant_id,last_stamp), UPDATE (last_stamp) ON "nsdemo_clock"."tenant_write_clock"',
    'GRANT SELECT, INSERT(tenant_id), UPDATE(tenant_id) ON "nsdemo_devicestatus".tenant_seal_lock']);
  assert.ok(!grants.some(line => /DELETE|TRUNCATE|devicestatus_write|window_time_text/.test(line)), 'no delete, truncate or view write');
  // The logical views of the lean and sealed domains (profile, food and activity are tables of their own names).
  for (const domain of ['entries', 'treatments', 'devicestatus']) assert.ok(!grants.some(line => line.includes('"nsdemo_' + domain + '"."' + domain + '"') || line.includes('"nsdemo_' + domain + '".' + domain + ' ')), domain + ' view');
  // Nothing on settings, authorization, secrets or the registry; no role membership; no clock insert or delete.
  for (const name of ['settings', 'display_settings', 'authorization', 'secrets', 'legacy', 'registry']) {
    assert.ok(!load.some(line => line.includes('"nsdemo_' + name + '"')), name);
  }
  assert.ok(!load.some(line => /^GRANT "?nsdemo_[a-z_]+"? TO/.test(line)));
  assert.ok(!load.some(line => /tenant_write_clock/.test(line) && /INSERT|DELETE|TRUNCATE/.test(line)));
});
