'use strict';
// Offline render check for K-CHANGE-A1 (maintainer ruling 2026-12-02): a K change is one apply that creates
// the new StatefulSet and `tk prune` removes the old. Evaluator and realtime sets are named for their K
// (evaluator-k<K>, realtime-k<K>) and carry the slices label in selector, Pod template and PodDisruptionBudget;
// Services and the spread span both sets; every address names the set; the three environments enable
// Tanka injectLabels (without it `tk prune` finds nothing); the connection budget and the namespace quota
// PostgreSQL keeps one Pod template across a K change inside a tier; the quota allows the old set. Red controls break each property on the rendered manifests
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
    // Services select by component only: they span both sets while a K change overlaps.
    for (const svc of Object.values(b).filter(x => x.kind === 'Service')) assert.equal(svc.spec.selector[LABEL], undefined, svc.metadata.name);
    // The spread selects its own set (component + slices label), so a new set does not count the old one.
    assert.equal(a.statefulset.spec.template.spec.topologySpreadConstraints[0].labelSelector.matchLabels[LABEL], '2');
    assert.equal(b.statefulset.spec.template.spec.topologySpreadConstraints[0].labelSelector.matchLabels[LABEL], '3');
    assert.deepEqual(b.statefulset.spec.template.spec.topologySpreadConstraints[0].labelSelector.matchLabels, b.statefulset.spec.selector.matchLabels);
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
  for (const role of ['evaluator', 'realtime']) {
    assert.ok(broken(v => { delete v.components[role].statefulset.spec.template.spec.topologySpreadConstraints[0].labelSelector.matchLabels[LABEL]; }).includes('k-change-sets'), role + ' spread by component only');
    assert.ok(broken(v => { v.components[role].statefulset.spec.template.spec.topologySpreadConstraints[0].labelSelector.matchLabels[LABEL] = '2'; }).includes('k-change-sets'), role + ' spread selects another set');
  }
});

// A K change inside a tier must not restart PostgreSQL: max_connections sits in its Pod template, so the
// template must be the same at every K inside the tier ceiling (kChangeCeilingFactor x the tier's K).
const pgTemplate = r => JSON.stringify(r.value.postgres.statefulset.spec.template);
const maxConnections = r => Number(r.value.postgres.statefulset.spec.template.spec.containers.find(c => c.name === 'postgres').args.find(a => a.startsWith('max_connections=')).split('=')[1]);

test('inside a tier, the PostgreSQL Pod template is the same at every K up to the tier ceiling, and a tier change moves it', () => {
  for (const [tier, ceiling] of [['1k', { evaluator: 4, realtime: 10 }], ['3k', { evaluator: 12, realtime: 26 }], ['5k', { evaluator: 18, realtime: 42 }], ['10k', { evaluator: 32, realtime: 42 }]]) {
    const first = render({ postgresSizing: tier });
    assert.equal(first.status, 0, tier + ' ' + first.error);
    const tierK = first.value.components.evaluator.statefulset.spec.replicas;
    assert.deepEqual(first.inventory.connectionBudget.kChangeCeiling, ceiling, tier);
    for (const slices of [{ evaluator: 1, realtime: 1 }, { evaluator: 2, realtime: 2 }, { evaluator: tierK + 1, realtime: ceiling.realtime - 1 }, ceiling]) {
      const r = render({ postgresSizing: tier, slices });
      assert.equal(r.status, 0, tier + ' ' + JSON.stringify(slices) + ' ' + r.error);
      assert.equal(pgTemplate(r), pgTemplate(first), tier + ' ' + JSON.stringify(slices));
      assert.equal(maxConnections(r), maxConnections(first));
      assert.ok(r.inventory.connectionBudget.budget <= maxConnections(r));
    }
    // previousSlices is not an input any more: it neither validates nor moves the template.
    assert.equal(first.inventory.connectionBudget.kChangeOverlap, undefined);
    // A K above the ceiling refuses, naming the tier and the way out.
    // A ceiling capped at the role's bound (realtime 42 at 5k and 10k, evaluator 32 at 10k) is the binding's own bound instead.
    const overSlices = { evaluator: ceiling.evaluator + 1, realtime: ceiling.realtime + 1 };
    const over = render({ postgresSizing: tier, slices: overSlices });
    assert.notEqual(over.status, 0, tier);
    assert.match(over.error, ceiling.realtime === 42 || ceiling.evaluator === 32 ? /slices.(realtime|evaluator) must be an integer 1..(42|32)/ : new RegExp('the ' + tier + ' tier sizes max_connections'));
  }
  assert.notEqual(maxConnections(render({ postgresSizing: '1k' })), maxConnections(render({ postgresSizing: '3k' })));
  // Red control: without a tier the value follows K (the property is the tier's, not an accident of the render).
  assert.notEqual(maxConnections(render({ slices: { evaluator: 2, realtime: 2 } })), maxConnections(render({ slices: { evaluator: 4, realtime: 4 } })));
  // Red control: an explicit max_connections that holds only a steady budget refuses a K that needs more.
  const small = render({ slices: { evaluator: 2, realtime: 2 } });
  const tight = render({ slices: { evaluator: 4, realtime: 4 }, postgresMaxConnections: small.inventory.connectionBudget.budget });
  assert.notEqual(tight.status, 0); assert.match(tight.error, /below the connection budget/);
});

test('the namespace quota allows an old set up to the ceiling, without a previous-K input', () => {
  const quotaPods = r => Number(r.value.budget.resourceQuota.spec.hard.pods);
  // Same K, with and without the 1k tier (ceiling evaluator 4, realtime 10 against 2 x K = 2): only the sliced sets
  // differ, each allowed its own copies + max(own, ceiling).
  const t1 = render({ postgresSizing: '1k', slices: { evaluator: 1, realtime: 1 } }), n1 = render({ slices: { evaluator: 1, realtime: 1 } });
  assert.equal(quotaPods(t1) - quotaPods(n1), ((1 + 4) - (1 + 2)) + ((1 + 10) - (1 + 2)));
  // No tier: the old set may be up to twice the new one (own + max(own, 2 x own)).
  const u = render({ slices: { evaluator: 2, realtime: 2 } }), uBase = render({});
  assert.deepEqual(u.inventory.connectionBudget.kChangeCeiling, { evaluator: 4, realtime: 4 });
  assert.deepEqual(uBase.inventory.connectionBudget.kChangeCeiling, { evaluator: 2, realtime: 2 });
  // previousSlices is gone from the inputs.
  assert.ok(!('previousSlices' in JSON.parse(fs.readFileSync(path.join(root, 'inputs.schema.json'))).properties));
});
