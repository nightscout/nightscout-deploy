'use strict';
// Offline checks of scripts/cold-backup.js and the three-part fixture render it uses. The refusals below happen before
// any cluster call (no NS_KUBE_CONTEXT is set, so a script that reached kubectl would refuse KUBE_CONTEXT_REQUIRED).
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..'), script = path.join(root, 'scripts/cold-backup.js');
const { manifestDigest } = require(script);
const parts = ['postgres', 'vault', 'provisionState'];

function evalFixture (code) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-k8s-cold-'));
  try {
    fs.writeFileSync(path.join(dir, 'jsonnetfile.json'), '{"version":1,"dependencies":[],"legacyImports":true}');
    fs.writeFileSync(path.join(dir, 'f.jsonnet'), `local f=import ${JSON.stringify(path.join(root, 'lib/ns/fixture.libsonnet'))};${code}`);
    const r = spawnSync('tk', ['eval', path.join(dir, 'f.jsonnet')], { encoding: 'utf8' });
    return { status: r.status, error: r.stderr, value: r.status === 0 ? JSON.parse(r.stdout) : null };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const map = fn => JSON.stringify(Object.fromEntries(parts.map(p => [p, fn(p)])));

test('the fixture render takes the three deployment parts, and refuses two', () => {
  const names = map(p => 'b-' + p.toLowerCase()), labels = '{"nightscout.org/run-id":"r"}';
  const r = evalFixture(`{snapshots:f.snapshots('a','c',${names},${names},${labels}),
    imported:f.imported('b','d','c',${map(p => 'h-' + p)},${names},${labels}),
    claims:f.claims('b','VolumeSnapshot',${names},${map(p => 'claim-' + p.toLowerCase())},${map(() => '1Gi')},'s',${labels})}`);
  assert.equal(r.status, 0, r.error);
  for (const key of ['snapshots', 'imported', 'claims']) assert.deepEqual(Object.keys(r.value[key]).sort(), [...parts].sort(), key);
  assert.equal(r.value.imported.vault[0].spec.deletionPolicy, 'Retain');
  assert.equal(r.value.claims.postgres.spec.dataSource.name, 'b-postgres');
  const two = JSON.stringify({ postgres: 'x', vault: 'y' });
  assert.notEqual(evalFixture(`f.snapshots('a','c',${two},${two})`).status, 0);
  // The four-part fixture copy (harness fixture_copy.py) is unchanged.
  const four = JSON.stringify({ postgres: 'p', vault: 'v', provisionState: 's', primerResults: 'r' });
  assert.equal(evalFixture(`std.length(std.objectFields(f.claims('b','VolumeSnapshot',${four},${four},${four},'s')))`).value, 4);
});

function fakeBackup () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-k8s-cold-backup-'));
  fs.chmodSync(dir, 0o700);
  fs.mkdirSync(path.join(dir, 'secrets'), { mode: 0o700 });
  const files = {};
  for (const name of ['ns-ca', 'ns-config-api', 'ns-credentials-postgres', 'ns-postgres-password', 'ns-signing-secret', 'ns-vault-tls']) {
    const body = JSON.stringify({ name, type: 'Opaque', data: { value: Buffer.from('synthetic-' + name).toString('base64') } }) + '\n';
    fs.writeFileSync(path.join(dir, 'secrets', name + '.json'), body, { mode: 0o600 });
    files['secrets/' + name + '.json'] = require('node:crypto').createHash('sha256').update(body).digest('hex');
  }
  const manifest = { version: 1, kind: 'kubernetes-cold-backup', backupId: 'cb-test', sourceCommit: 'a'.repeat(40), deployCommit: 'b'.repeat(40),
    images: { app: 'app@sha256:' + '1'.repeat(64), postgres: 'pg@sha256:' + '2'.repeat(64) },
    snapshots: { driver: 'd', snapshotClass: 'c', storageClass: 's', parts: Object.fromEntries(parts.map(p => [p, { handle: 'h-' + p, snapshot: 's-' + p, claimCapacity: '1Gi' }])) },
    secrets: Object.keys(files).map(f => path.basename(f, '.json')).sort(), files };
  manifest.digest = manifestDigest(manifest);
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 });
  return { dir, manifest };
}
const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH } });

test('restore refuses an edited manifest, an edited Secret file and a readable directory before any cluster call', () => {
  const { dir, manifest } = fakeBackup();
  try {
    const inputs = path.join(dir, 'inputs.json');
    fs.writeFileSync(inputs, JSON.stringify({ namespace: 'n', runId: 'r', sourceCommit: manifest.sourceCommit, imageDeployCommit: manifest.deployCommit,
      images: manifest.images, storage: { mode: 'existing-claim', claims: { postgres: 'p', vault: 'v', provisionState: 's' } } }));
    // Green: a consistent backup passes verification and stops only at the missing cluster context.
    assert.match(run('restore', dir, inputs).stderr, /^KUBE_CONTEXT_REQUIRED/);
    const edited = { ...manifest, snapshots: { ...manifest.snapshots, parts: { ...manifest.snapshots.parts, postgres: { ...manifest.snapshots.parts.postgres, handle: 'other' } } } };
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(edited));
    assert.match(run('restore', dir, inputs).stderr, /^RESTORE_MANIFEST_DIGEST_MISMATCH/);
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
    fs.appendFileSync(path.join(dir, 'secrets/ns-signing-secret.json'), ' ');
    assert.match(run('restore', dir, inputs).stderr, /^RESTORE_FILE_DIGEST_MISMATCH: secrets\/ns-signing-secret.json/);
    fs.chmodSync(dir, 0o755);
    assert.match(run('restore', dir, inputs).stderr, /^RESTORE_BACKUP_NOT_PRIVATE/);
    fs.chmodSync(dir, 0o700);
    const other = path.join(dir, 'other.json');
    fs.writeFileSync(other, JSON.stringify({ ...JSON.parse(fs.readFileSync(inputs)), sourceCommit: 'c'.repeat(40) }));
    fs.writeFileSync(path.join(dir, 'secrets/ns-signing-secret.json'), fs.readFileSync(path.join(dir, 'secrets/ns-signing-secret.json'), 'utf8').trimEnd() + '\n');
    assert.match(run('restore', dir, other).stderr, /^RESTORE_SOURCE_MISMATCH/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('backup refuses an existing or relative target before any cluster call', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-k8s-cold-target-'));
  try {
    assert.match(run('backup', '/dev/null', dir, 'c').stderr, /^BACKUP_TARGET_REFUSED/);
    assert.match(run('backup', '/dev/null', 'relative', 'c').stderr, /^BACKUP_TARGET_REFUSED/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
