'use strict';
// The legacy move controller on Kubernetes, as on Compose (compose.yaml admin, prepare.js, migration.js): the seed makes
// the migration login's password (ns-credentials-migration, provision only) and the admin document ns_migration_pg; the
// bootstrap mounts the password (optional, so an older fixture's Secrets still apply); admin carries the controller's
// multitenant URL and core's comparator, and no loader (the operator's command, unset as on Compose).
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..'), multitenant = path.resolve(root, '../compose/multitenant');
const show = expression => JSON.parse(execFileSync('tk', ['eval', 'environments/synthetic', '-e', expression], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 }));

test('admin carries the move controller settings Compose gives it, and no loader', () => {
  const env = Object.fromEntries(show('admin.deployment.spec.template.spec.containers[0].env').filter(e => 'value' in e).map(e => [e.name, e.value]));
  assert.equal(env.NS_MIGRATION_MULTITENANT_URL, 'http://api:1337');
  assert.equal(env.NS_MIGRATION_COMPARATOR, 'node bin/nightscout.js compare');
  assert.equal(env.NS_MIGRATION_LOADER, undefined);
  assert.ok(show('inventory').documents.admin.includes('ns_migration_pg'));
});

test('only the bootstrap step mounts the migration password, from an optional Secret', () => {
  const spec = show('provision.job.spec.template.spec');
  const volume = spec.volumes.find(v => v.name === 'credentials-migration');
  assert.deepEqual(volume.secret, { secretName: 'ns-credentials-migration', defaultMode: 288, optional: true });
  const mounting = [...spec.initContainers, ...spec.containers].filter(c => (c.volumeMounts || []).some(m => m.name === 'credentials-migration'));
  assert.deepEqual(mounting.map(c => [c.name, c.volumeMounts.find(m => m.name === 'credentials-migration').mountPath]), [['bootstrap', '/run/ns-credentials/migration']]);
  assert.ok(show('inventory').seed.credentials.includes('ns-credentials-migration'));
});

test('the seed writes the migration password and the admin document', { skip: !process.env.NS_TEST_CORE }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-k8s-migration-'));
  try {
    const app = path.join(dir, 'app'), seed = path.join(dir, 'seed');
    fs.mkdirSync(path.join(app, 'deploy'), { recursive: true }); fs.mkdirSync(seed);
    fs.cpSync(multitenant, path.join(app, 'deploy/multitenant'), { recursive: true });
    for (const name of ['lib', 'migrations', 'node_modules', 'package.json']) fs.symlinkSync(path.resolve(process.env.NS_TEST_CORE, name), path.join(app, name));
    execFileSync('node', [path.join(root, 'ops/seed.cjs')], { cwd: app, env: { ...process.env, NS_SEED_ROOT: seed, NS_STORAGE_KEYS_NAMESPACE: 'nsdemo_storage_keys' }, stdio: 'pipe' });
    assert.match(fs.readFileSync(path.join(seed, 'credentials/migration/migration'), 'utf8'), /^[a-f0-9]{64}\n$/);
    assert.equal(new URL(fs.readFileSync(path.join(seed, 'roles/admin/ns_migration_pg'), 'utf8').trim()).username, 'nsdemo_migration');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
