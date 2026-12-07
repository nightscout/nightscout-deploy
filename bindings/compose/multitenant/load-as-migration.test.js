'use strict';
// The cohort loader wrapper (load-as-migration.js): the migration login as the load's target, nothing rendered.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const { targetEnv } = require('./load-as-migration');

test('the target is admin\'s migration connection from the secrets directory, and the evaluator pending row', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-loadmig-'));
  try {
    fs.writeFileSync(path.join(dir, 'ns_migration_pg'), 'postgres://ns_migration:synthetic@postgres:5432/nightscout\n', { mode: 0o600 });
    const env = targetEnv({ NS_SECRETS_DIR: dir });
    assert.equal(env.NS_LOAD_TARGET_PG, 'postgres://ns_migration:synthetic@postgres:5432/nightscout');
    assert.equal(env.NS_LOAD_TARGET_NAMESPACES, undefined);
    assert.deepEqual(JSON.parse(env.NS_LOAD_EVALUATOR), { consumer: 'evaluator-compose-demo-completed' });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('an explicit evaluator row wins; without a migration connection the target stays unset (core answers LOAD_TARGET_UNCONFIGURED)', () => {
  const env = targetEnv({ NS_SECRETS_DIR: '/nonexistent', NS_LOAD_EVALUATOR: '{}' });
  assert.equal(env.NS_LOAD_EVALUATOR, '{}');
  assert.equal(env.NS_LOAD_TARGET_PG, undefined);
});

test('the file runs core\'s nightscout load and prints its receipt', () => {
  const run = spawnSync(process.execPath, [path.join(__dirname, 'load-as-migration.js')], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.equal(run.status, 64);
  const receipt = JSON.parse(run.stdout.trim().split('\n').pop());
  assert.equal(receipt.verb, 'load');
  assert.equal(receipt.ok, false);
  assert.equal(receipt.checked[0].detail.code, 'LOAD_USAGE');
});
