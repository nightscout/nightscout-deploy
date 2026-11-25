'use strict';
// PostgreSQL data checksums at initdb (decision fixture-data-checksums): on by default for lab and capacity
// renders, unchanged for the standard render, and an explicit binding input either way.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..'), inputs = JSON.parse(fs.readFileSync(path.join(root, 'environments/synthetic/inputs.json')));
function render (overrides) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-k8s-pgchecksums-'));
  try {
    fs.mkdirSync(path.join(dir, 'environments/test'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'jsonnetfile.json'), '{"version":1,"dependencies":[],"legacyImports":true}');
    fs.copyFileSync(path.join(root, 'environments/synthetic/spec.json'), path.join(dir, 'environments/test/spec.json'));
    fs.writeFileSync(path.join(dir, 'environments/test/main.jsonnet'), `local ns=import ${JSON.stringify(path.join(root, 'lib/ns/nightscout.libsonnet'))};local r=ns.new(std.mergePatch(${JSON.stringify(inputs)},${JSON.stringify(overrides)}));r+{inventoryOut: r.inventory}`);
    const r = spawnSync('tk', ['eval', 'environments/test'], { cwd: dir, encoding: 'utf8', maxBuffer: 64 << 20 });
    return { status: r.status, error: r.stderr, value: r.status === 0 ? JSON.parse(r.stdout) : null };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const initdb = m => m.postgres.statefulset.spec.template.spec.containers.find(c => c.name === 'postgres').env.filter(e => e.name === 'POSTGRES_INITDB_ARGS');
const ON = [{ name: 'POSTGRES_INITDB_ARGS', value: '--data-checksums' }];

test('a capacity render (existing-capacity) initialises PostgreSQL with data checksums by default', () => {
  const r = render({});
  assert.equal(r.status, 0, r.error);
  assert.deepEqual(initdb(r.value), ON);
  assert.deepEqual(r.value.inventoryOut.postgresDataChecksums, { enabled: true, basis: 'lab-or-capacity-default' });
});

test('a standard render with lab metrics is a lab render and is on by default', () => {
  const r = render({ profile: 'standard', storage: { mode: 'dynamic' }, labMetrics: { enabled: true } });
  assert.equal(r.status, 0, r.error);
  assert.deepEqual(initdb(r.value), ON);
});

test('the standard (production) render is unchanged: no initdb argument', () => {
  const r = render({ profile: 'standard', storage: { mode: 'dynamic' } });
  assert.equal(r.status, 0, r.error);
  assert.deepEqual(initdb(r.value), []);
  assert.deepEqual(r.value.inventoryOut.postgresDataChecksums, { enabled: false, basis: 'standard-default' });
});

test('the binding input is explicit either way and refuses a non-boolean', () => {
  const off = render({ postgresDataChecksums: false });
  assert.equal(off.status, 0, off.error);
  assert.deepEqual(initdb(off.value), []);
  assert.deepEqual(off.value.inventoryOut.postgresDataChecksums, { enabled: false, basis: 'authored' });
  const on = render({ profile: 'standard', storage: { mode: 'dynamic' }, postgresDataChecksums: true });
  assert.equal(on.status, 0, on.error);
  assert.deepEqual(initdb(on.value), ON);
  const bad = render({ postgresDataChecksums: 'yes' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.error, /postgresDataChecksums must be null, true or false/);
});
