'use strict';
// Offline render check for C5 api-rolling-update (maintainer, 2026-11-28; amended 2026-11-30, RS): the
// api Deployment rolls with maxUnavailable 0 and the default surge, its api container has a preStop
// sleep that the grace period holds with core's 10 s shutdown bound, apiReplicas (two or more)
// replicas and a PodDisruptionBudget; tenant-admin stays one Recreate replica. Red controls
// break each property on the rendered manifests and expect the invariant to fail.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..'), inputs = JSON.parse(fs.readFileSync(path.join(root, 'environments/synthetic/inputs.json')));
const composeDir = path.resolve(root, '../compose/multitenant');
const { checks, manifests } = require('./invariants');

function render (overrides) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-k8s-api-rolling-'));
  try {
    fs.mkdirSync(path.join(dir, 'environments/test'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'jsonnetfile.json'), '{"version":1,"dependencies":[],"legacyImports":true}');
    fs.copyFileSync(path.join(root, 'environments/synthetic/spec.json'), path.join(dir, 'environments/test/spec.json'));
    fs.writeFileSync(path.join(dir, 'environments/test/main.jsonnet'), `local ns=import ${JSON.stringify(path.join(root, 'lib/ns/nightscout.libsonnet'))};ns.new(std.mergePatch(${JSON.stringify(inputs)},${JSON.stringify(overrides)}))`);
    const r = spawnSync('tk', ['eval', 'environments/test'], { cwd: dir, encoding: 'utf8', maxBuffer: 64 << 20 });
    if (r.status !== 0) return { status: r.status, error: r.stderr, value: null };
    const inventory = spawnSync('tk', ['eval', 'environments/test', '-e', 'inventory'], { cwd: dir, encoding: 'utf8', maxBuffer: 64 << 20 });
    return { status: inventory.status, error: inventory.stderr, value: JSON.parse(r.stdout), inventory: JSON.parse(inventory.stdout) };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const failing = (value, inventory) => checks(manifests(value), inventory, composeDir, {}).filter(r => r.failures.length).map(r => r.name);

// The K base shape: evaluator and realtime K 8 (plannable point), 3,000 tenants, apiReplicas 6.
const K_BASE = { tenantCount: 3000, apiReplicas: 6, inputTransport: 'writer-driven', slices: { evaluator: 8, realtime: 8 } };

test('api rolls with maxUnavailable 0, a preStop sleep inside the grace, apiReplicas replicas and a PDB; tenant-admin stays Recreate', () => {
  for (const overrides of [{}, K_BASE]) {
    const r = render(overrides);
    assert.equal(r.status, 0, r.error);
    const api = r.value.components.api.deployment, admin = r.value.components['tenant-admin'].deployment;
    assert.deepEqual(api.spec.strategy, { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: 0 } });
    const container = api.spec.template.spec.containers.find(c => c.name === 'api');
    assert.deepEqual(container.lifecycle, { preStop: { sleep: { seconds: 5 } } });
    assert.ok(api.spec.template.spec.terminationGracePeriodSeconds > 5 + 10);
    for (const role of ['evaluator', 'realtime']) {
      const set = r.value.components[role].statefulset;
      for (const c of set.spec.template.spec.containers) assert.equal(c.lifecycle, undefined, role);
      assert.equal(set.spec.minReadySeconds, 15, role);
      // C5(6), maintainer 2026-12-02: a disruption budget (per set) and a default hostname spread (by component, spanning both sets of a K change) per sliced role.
      assert.deepEqual(r.value.components[role].disruptionBudget.spec, { maxUnavailable: 1, selector: { matchLabels: set.spec.selector.matchLabels } }, role);
      assert.deepEqual(set.spec.template.spec.topologySpreadConstraints, [{ maxSkew: 1, topologyKey: 'kubernetes.io/hostname',
        whenUnsatisfiable: 'ScheduleAnyway', labelSelector: { matchLabels: Object.fromEntries(Object.entries(set.spec.selector.matchLabels).filter(([key]) => key !== 'nightscout.org/slices')) } }], role);
    }
    assert.equal(api.spec.replicas, overrides.apiReplicas || 2);
    const pdb = r.value.components.api.disruptionBudget;
    assert.equal(pdb.kind, 'PodDisruptionBudget'); assert.equal(pdb.apiVersion, 'policy/v1');
    assert.deepEqual(pdb.spec, { maxUnavailable: 1, selector: { matchLabels: api.spec.selector.matchLabels } });
    assert.deepEqual([admin.spec.replicas, admin.spec.strategy], [1, { type: 'Recreate' }]);
    assert.deepEqual(failing(r.value, r.inventory), []);
  }
});

test('red controls: Recreate api, one api replica, a missing PDB, other rolling parameters, no preStop, a grace below sleep + drain, a rolling tenant-admin', () => {
  const r = render({});
  assert.equal(r.status, 0, r.error);
  const broken = mutate => { const value = structuredClone(r.value); mutate(value); return failing(value, r.inventory); };
  assert.deepEqual(broken(v => { v.components.api.deployment.spec.strategy = { type: 'Recreate' }; }), ['api-rolling-update']);
  assert.deepEqual(broken(v => { v.components.api.deployment.spec.replicas = 1; }), ['api-rolling-update']);
  assert.deepEqual(broken(v => { delete v.components.api.disruptionBudget; }), ['api-rolling-update']);
  assert.deepEqual(broken(v => { v.components.api.deployment.spec.strategy.rollingUpdate = { maxSurge: 1, maxUnavailable: 0 }; }), ['api-rolling-update']);
  assert.deepEqual(broken(v => { delete v.components.api.deployment.spec.strategy.rollingUpdate; }), ['api-rolling-update']);
  assert.deepEqual(broken(v => { for (const c of v.components.api.deployment.spec.template.spec.containers) delete c.lifecycle; }), ['api-rolling-update']);
  assert.deepEqual(broken(v => { v.components.api.deployment.spec.template.spec.terminationGracePeriodSeconds = 15; }), ['api-rolling-update']);
  assert.deepEqual(broken(v => { delete v.components.evaluator.statefulset.spec.minReadySeconds; }), ['slice-rollout-pacing']);
  assert.deepEqual(broken(v => { delete v.components.realtime.statefulset.spec.minReadySeconds; }), ['slice-rollout-pacing']);
  assert.deepEqual(broken(v => { v.components['tenant-admin'].deployment.spec.strategy = { type: 'RollingUpdate' }; }), ['no-overlap-update']);
  const one = render({ apiReplicas: 1 });
  assert.notEqual(one.status, 0);
  assert.match(one.error, /apiReplicas must be an integer 2\.\.16/);
  const short = render({ terminationGraceSeconds: 15 });
  assert.notEqual(short.status, 0);
  assert.match(short.error, /terminationGraceSeconds must exceed the api preStop sleep plus the core shutdown bound/);
});
