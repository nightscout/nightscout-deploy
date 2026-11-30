'use strict';
// Offline render check: storageKeysNamespace reaches the bootstrap, api, evaluator and realtime only
// (realtime reads the lean clinical tables through its window role).
// null renders the document-backed deployment unchanged.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..'), inputs = JSON.parse(fs.readFileSync(path.join(root, 'environments/synthetic/inputs.json')));
function render (overrides) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-k8s-storagekeys-'));
  try {
    fs.mkdirSync(path.join(dir, 'environments/test'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'jsonnetfile.json'), '{"version":1,"dependencies":[],"legacyImports":true}');
    fs.copyFileSync(path.join(root, 'environments/synthetic/spec.json'), path.join(dir, 'environments/test/spec.json'));
    fs.writeFileSync(path.join(dir, 'environments/test/main.jsonnet'), `local ns=import ${JSON.stringify(path.join(root, 'lib/ns/nightscout.libsonnet'))};local rendered=ns.new(std.mergePatch(${JSON.stringify(inputs)},${JSON.stringify(overrides)}));{inventory:rendered.inventory,components:rendered.components,provision:rendered.provision}`);
    const r = spawnSync('tk', ['eval', 'environments/test'], { cwd: dir, encoding: 'utf8' });
    return { status: r.status, error: r.stderr, value: r.status === 0 ? JSON.parse(r.stdout) : null };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const container = (value, role) => {
  const c = value.components[role];
  return (c.statefulset || c.deployment).spec.template.spec.containers.find(x => x.name === role);
};
const bootstrapStep = value => value.provision.job.spec.template.spec.initContainers.find(x => x.name === 'bootstrap');
const named = env => env.filter(x => x.name === 'NS_STORAGE_KEYS_NAMESPACE');
test('storageKeysNamespace null leaves every role and the bootstrap without the setting', () => {
  const base = render({});
  assert.equal(base.status, 0, base.error);
  assert.deepEqual(named(bootstrapStep(base.value).env), []);
  assert.equal(base.value.inventory.storageKeysNamespace, undefined);
  for (const role of ['api', 'evaluator', 'realtime', 'tenant-admin']) assert.deepEqual(named(container(base.value, role).env), [], role);
});
test('storageKeysNamespace reaches the bootstrap, api, evaluator and realtime, and no other role', () => {
  const base = render({}), r = render({ storageKeysNamespace: 'nsdemo_storagekeys' });
  assert.equal(r.status, 0, r.error);
  const row = [{ name: 'NS_STORAGE_KEYS_NAMESPACE', value: 'nsdemo_storagekeys' }];
  assert.equal(r.value.inventory.storageKeysNamespace, row[0].value);
  assert.deepEqual(named(bootstrapStep(r.value).env), row);
  for (const role of ['api', 'evaluator', 'realtime']) assert.deepEqual(named(container(r.value, role).env), row, role);
  for (const role of ['tenant-admin']) assert.deepEqual(container(r.value, role).env, container(base.value, role).env, role + ' unchanged');
});
