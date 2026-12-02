'use strict';
// Offline render check for K-CHANGE-A1 (maintainer ruling 2026-12-02): a K change is one apply that creates
// the new StatefulSet and `tk prune` removes the old. Evaluator and realtime sets are named for their K
// (evaluator-k<K>, realtime-k<K>) and carry the slices label in selector, Pod template and PodDisruptionBudget;
// Services and the spread span both sets; every address names the set; the three environments enable
// Tanka injectLabels (without it `tk prune` finds nothing); the connection budget and the namespace quota
// hold the overlap of the old and the new set. Red controls break each property on the rendered manifests
// and expect the k-change-sets invariant (or the budget refusal) to fail.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..'), inputs = JSON.parse(fs.readFileSync(path.join(root, 'environments/synthetic/inputs.json')));
const composeDir = path.resolve(root, '../compose/multitenant');
const { checks, manifests } = require('./invariants');
const LABEL = 'nightscout.org/slices';

function render (overrides) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-k8s-kchange-'));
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
const env = (set, role, name) => set.spec.template.spec.containers.find(c => c.name === role).env.find(e => e.name === name);

test('each K renders its own set: name, slices label in selector, template and budget; the old selector never matches the new Pods', () => {
  const old = render({ slices: { evaluator: 2, realtime: 2 } }), now = render({ slices: { evaluator: 3, realtime: 3 } });
  for (const r of [old, now]) { assert.equal(r.status, 0, r.error); assert.deepEqual(failing(r.value, r.inventory), []); }
  for (const role of ['evaluator', 'realtime']) {
    const a = old.value.components[role], b = now.value.components[role];
    assert.equal(a.statefulset.metadata.name, role + '-k2'); assert.equal(b.statefulset.metadata.name, role + '-k3');
    assert.notEqual(a.disruptionBudget.metadata.name, b.disruptionBudget.metadata.name);
    for (const [set, pdb, k] of [[a.statefulset, a.disruptionBudget, '2'], [b.statefulset, b.disruptionBudget, '3']]) {
      assert.equal(set.spec.selector.matchLabels[LABEL], k); assert.equal(set.spec.template.metadata.labels[LABEL], k);
      assert.equal(pdb.spec.selector.matchLabels[LABEL], k);
      assert.equal(set.spec.serviceName, role === 'evaluator' ? 'evaluator' : 'realtime-peers');
    }
    // Disjoint: the old selector does not select the new Pods (a selector is immutable; a new set is new).
    const matches = (sel, labels) => Object.entries(sel).every(([key, v]) => labels[key] === v);
    assert.ok(!matches(a.statefulset.spec.selector.matchLabels, b.statefulset.spec.template.metadata.labels));
    assert.ok(!matches(b.statefulset.spec.selector.matchLabels, a.statefulset.spec.template.metadata.labels));
    // Services and the spread select by component only: they span both sets while a K change overlaps.
    for (const svc of Object.values(b).filter(x => x.kind === 'Service')) assert.equal(svc.spec.selector[LABEL], undefined, svc.metadata.name);
    assert.equal(b.statefulset.spec.template.spec.topologySpreadConstraints[0].labelSelector.matchLabels[LABEL], undefined);
  }
  assert.equal(env(now.value.components.evaluator.statefulset, 'evaluator', 'NS_REALTIME_SLICE_URL').value, 'http://realtime-k3-{i}.realtime-peers:19003/');
  assert.equal(env(now.value.components.realtime.statefulset, 'realtime', 'NS_EVALUATOR_SLICE_URL').value, 'http://evaluator-k3-{i}.evaluator:19002/');
  const map = JSON.parse(now.value.socketEdge.deployment.spec.template.spec.containers[0].env.find(e => e.name === 'NS_REALTIME_STATIC_ROUTE_MAP').value);
  assert.deepEqual(map.upstreams.map(u => /^http:\/\/(realtime-k3-\d)\./.exec(u)[1]), ['realtime-k3-0', 'realtime-k3-1', 'realtime-k3-2']);
});

test('the three environments enable Tanka injectLabels, which `tk prune` needs to find the old set', () => {
  for (const name of fs.readdirSync(path.join(root, 'environments'))) {
    const file = path.join(root, 'environments', name, 'spec.json');
    if (fs.existsSync(file)) assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).spec.injectLabels, true, name);
  }
});

test('red controls: a missing or stale slices label, an address of the old name, a set not named for its K, a spanning Service selector', () => {
  const r = render({ slices: { evaluator: 3, realtime: 3 } });
  assert.equal(r.status, 0, r.error);
  const broken = mutate => { const value = structuredClone(r.value); mutate(value); return failing(value, r.inventory); };
  assert.deepEqual(broken(() => {}), []);
  for (const role of ['evaluator', 'realtime']) {
    assert.ok(broken(v => { delete v.components[role].statefulset.spec.selector.matchLabels[LABEL]; }).includes('k-change-sets'), role + ' selector label');
    assert.ok(broken(v => { v.components[role].statefulset.spec.template.metadata.labels[LABEL] = '2'; }).includes('k-change-sets'), role + ' stale template label');
    assert.ok(broken(v => { v.components[role].disruptionBudget.spec.selector.matchLabels = { 'app.kubernetes.io/component': role }; }).includes('k-change-sets'), role + ' PDB without label');
    assert.ok(broken(v => { v.components[role].statefulset.metadata.name = role + '-k2'; }).includes('k-change-sets'), role + ' name not for K');
  }
  assert.ok(broken(v => { env(v.components.api.deployment, 'api', 'NS_EVALUATOR_SLICE_URL').value = 'http://evaluator-{i}.evaluator:19002/'; }).includes('k-change-sets'), 'old evaluator address');
  assert.ok(broken(v => { v.socketEdge.deployment.spec.template.spec.containers[0].env.find(e => e.name === 'NS_REALTIME_STATIC_ROUTE_MAP').value = JSON.stringify({ version: 1, rule: 'sha256-range-v1', count: 3, upstreams: ['http://realtime-0.realtime-peers:1339/', 'http://realtime-1.realtime-peers:1339/', 'http://realtime-2.realtime-peers:1339/'] }); }).includes('k-change-sets'), 'old route map');
  assert.ok(broken(v => { v.components.evaluator.intake.spec.selector[LABEL] = '3'; }).includes('k-change-sets'), 'Service selects one set');
});

test('the connection budget and the namespace quota hold the old and the new set while both exist', () => {
  const base = render({ slices: { evaluator: 2, realtime: 2 } }), down = render({ slices: { evaluator: 2, realtime: 2 }, previousSlices: { evaluator: 6, realtime: 9 } });
  assert.equal(base.status, 0, base.error); assert.equal(down.status, 0, down.error);
  const a = base.inventory.connectionBudget, b = down.inventory.connectionBudget;
  // Default (previous = the new K): the waiting set's pre-owner connections only. Realtime 2 pods x (operation 8 + registry 2 + owner 1).
  assert.deepEqual(a.kChangeOverlap, { realtime: { pools: 2 * 11, pods: 2 }, evaluator: { pools: 2 * 13, pods: 2 } });
  // K down from 6/9: the old set serves at full pools (realtime 4+5+8 = 17, evaluator 8+2+6+8 = 24) beside the waiting new set.
  assert.deepEqual(b.kChangeOverlap, { realtime: { pools: 9 * 17 + 2 * 11 - 2 * 17, pods: 9 }, evaluator: { pools: 6 * 24 + 2 * 13 - 2 * 24, pods: 6 } });
  assert.ok(b.budget > a.budget);
  // An explicit max_connections that holds only the steady budget refuses a K down without previousSlices stated.
  const tight = render({ slices: { evaluator: 2, realtime: 2 }, previousSlices: { evaluator: 6, realtime: 9 }, postgresMaxConnections: a.budget });
  assert.notEqual(tight.status, 0); assert.match(tight.error, /below the connection budget/);
  // Quota: pods allowed for a sliced set are its own K plus the larger of the new and the old K.
  const quotaPods = r => Number(r.value.budget.resourceQuota.spec.hard.pods);
  assert.equal(quotaPods(down) - quotaPods(base), (2 + 6 - 4) + (2 + 9 - 4));
});

test('placementByWorkload stays keyed by role for the sliced StatefulSets', () => {
  const r = render({ slices: { realtime: 2 }, placementByWorkload: { realtime: { nodeSelector: { 'synthetic.example/purpose': 'x' } } } });
  assert.equal(r.status, 0, r.error);
  assert.equal(r.value.components.realtime.statefulset.spec.template.spec.nodeSelector['synthetic.example/purpose'], 'x');
});
