'use strict';
// The cohort loader wrapper (load-as-migration.js): the migration login as the load's target, the namespaces it is
// granted on (migration.js loadGrants), nothing rendered.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const { targetEnv } = require('./load-as-migration');

test('the target is admin\'s migration connection from the secrets directory, and the namespaces the migration login is granted on', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-loadmig-'));
  try {
    fs.writeFileSync(path.join(dir, 'ns_migration_pg'), 'postgres://nsdemo_migration:synthetic@postgres:5432/nightscout\n', { mode: 0o600 });
    const env = targetEnv({ NS_SECRETS_DIR: dir, NS_STORAGE_KEYS_NAMESPACE: 'nsdemo_storage_keys' });
    assert.equal(env.NS_LOAD_TARGET_PG, 'postgres://nsdemo_migration:synthetic@postgres:5432/nightscout');
    const namespaces = JSON.parse(env.NS_LOAD_TARGET_NAMESPACES);
    assert.deepEqual(Object.keys(namespaces).sort(), ['activity', 'clock', 'devicestatus', 'entries', 'food', 'profile', 'storageKeys', 'treatments']);
    assert.equal(namespaces.storageKeys, 'nsdemo_storage_keys');
    assert.deepEqual(JSON.parse(env.NS_LOAD_EVALUATOR), { namespace: 'nsdemo_eval_checkpoint', consumer: 'evaluator-compose-demo-completed' });
    // Every target schema is one the migration login holds USAGE on (migration.js loadGrants).
    process.env.NS_STORAGE_KEYS_NAMESPACE = 'nsdemo_storage_keys';
    const granted = require('./migration').loadGrants(require('./config').layout()).join('\n');
    for (const [kind, name] of Object.entries(namespaces)) assert.match(granted, new RegExp('ON SCHEMA "' + name + '" TO "nsdemo_migration"'), kind);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('explicit values win; without a layout or a migration connection the target stays unset (core answers LOAD_TARGET_UNCONFIGURED)', () => {
  const env = targetEnv({ NS_SECRETS_DIR: '/nonexistent', NS_STORAGE_KEYS_NAMESPACE: 'nsdemo_storage_keys', NS_LOAD_TARGET_NAMESPACES: '{"x":"y"}', NS_LOAD_EVALUATOR: '{}' });
  assert.equal(env.NS_LOAD_TARGET_NAMESPACES, '{"x":"y"}');
  assert.equal(env.NS_LOAD_EVALUATOR, '{}');
  assert.equal(env.NS_LOAD_TARGET_PG, undefined);
  const bare = targetEnv({ NS_SECRETS_DIR: '/nonexistent' });
  assert.equal(bare.NS_LOAD_TARGET_PG, undefined);
  assert.equal(bare.NS_LOAD_TARGET_NAMESPACES, undefined);
});

test('the file runs core\'s nightscout load and prints its receipt', () => {
  const run = spawnSync(process.execPath, [path.join(__dirname, 'load-as-migration.js')], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.equal(run.status, 64);
  const receipt = JSON.parse(run.stdout.trim().split('\n').pop());
  assert.equal(receipt.verb, 'load');
  assert.equal(receipt.ok, false);
  assert.equal(receipt.checked[0].detail.code, 'LOAD_USAGE');
});
