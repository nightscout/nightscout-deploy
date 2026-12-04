'use strict';
// Slice counts follow the inputs (C5(6), maintainer 2026-12-04: no fixed 1..32 / 1..42). The only upper bound on
// evaluator and realtime K is core's slice limit (lib/pool-membership/slice.js MAX_MEMBERS, 1024: an owner marker packs
// ruleId x 1024 + K into one oid), and every K-sized environment value stays inside Linux's per-string limit
// (MAX_ARG_STRLEN, 128 KiB) at that K under the longest namespace. NS_TEST_CORE names a core tree for the parity check.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..'), inputs = JSON.parse(fs.readFileSync(path.join(root, 'environments/synthetic/inputs.json')));
const core = process.env.NS_TEST_CORE;
const SLICE_LIMIT = 1024;
const MAX_ARG_STRLEN = 131072;

function render (overrides) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-k8s-kfollows-'));
  try {
    fs.mkdirSync(path.join(dir, 'environments/test'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'jsonnetfile.json'), '{"version":1,"dependencies":[],"legacyImports":true}');
    fs.copyFileSync(path.join(root, 'environments/synthetic/spec.json'), path.join(dir, 'environments/test/spec.json'));
    fs.writeFileSync(path.join(dir, 'environments/test/main.jsonnet'), `local ns=import ${JSON.stringify(path.join(root, 'lib/ns/nightscout.libsonnet'))};ns.new(std.mergePatch(${JSON.stringify(inputs)},${JSON.stringify(overrides)}))`);
    const r = spawnSync('tk', ['eval', 'environments/test'], { cwd: dir, encoding: 'utf8', maxBuffer: 256 << 20 });
    if (r.status !== 0) return { status: r.status, error: r.stderr, value: null };
    const inventory = spawnSync('tk', ['eval', 'environments/test', '-e', 'inventory'], { cwd: dir, encoding: 'utf8', maxBuffer: 256 << 20 });
    return { status: inventory.status, error: inventory.stderr, value: JSON.parse(r.stdout), inventory: JSON.parse(inventory.stdout) };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const containersOf = value => {
  const out = [];
  const walk = node => {
    if (!node || typeof node !== 'object') return;
    if (node.kind && node.spec?.template?.spec?.containers) out.push(...node.spec.template.spec.containers);
    for (const v of Object.values(node)) walk(v);
  };
  walk(value);
  return out;
};
const env = (container, name) => (container.env || []).find(row => row.name === name);
const set = (value, role) => value.components[role].statefulset;

test('evaluator and realtime K 64 render: one Pod per ordinal, K in every reader, a 64-upstream route map', () => {
  const r = render({ slices: { evaluator: 64, realtime: 64 } });
  assert.equal(r.status, 0, r.error);
  assert.deepEqual([r.inventory.slices.evaluator, r.inventory.slices.realtime], [64, 64]);
  assert.equal(set(r.value, 'evaluator').spec.replicas, 64);
  assert.equal(set(r.value, 'realtime').spec.replicas, 64);
  const realtime = set(r.value, 'realtime').spec.template.spec.containers.find(x => x.name === 'realtime');
  assert.equal(env(realtime, 'NS_SLICE_COUNT').value, '64');
  const evaluator = set(r.value, 'evaluator').spec.template.spec.containers.find(x => x.name === 'evaluator');
  assert.equal(env(evaluator, 'NS_EVALUATOR_SLICES').value, '64');
  assert.equal(JSON.parse(env(evaluator, 'NS_REALTIME_SLICE_PEERS').value).length, 64);
  const edge = r.value.socketEdge.deployment.spec.template.spec.containers[0];
  assert.equal(env(edge, 'NS_REALTIME_STATIC_COUNT').value, '64');
  const map = JSON.parse(env(edge, 'NS_REALTIME_STATIC_ROUTE_MAP').value);
  assert.equal(map.count, 64); assert.equal(map.upstreams.length, 64);
  assert.equal(new Set(map.upstreams).size, 64);
});

test('a derived evaluator K above 32 renders from the roster (ceil(tenantCount / evaluatorTenantsPerSlice))', () => {
  const r = render({ tenantCount: 10000, evaluatorTenantsPerSlice: 150 });
  assert.equal(r.status, 0, r.error);
  assert.equal(r.inventory.slices.evaluator, 67);
  assert.equal(set(r.value, 'evaluator').spec.replicas, 67);
});

test('the K-change ceiling is the tier factor x the tier K, with no role cap', () => {
  const r = render({ postgresSizing: '10k' });
  assert.equal(r.status, 0, r.error);
  const tier = r.inventory.slices, factor = 2;
  assert.deepEqual(r.inventory.connectionBudget.kChangeCeiling, { evaluator: factor * tier.evaluator, realtime: factor * tier.realtime });
  const up = render({ postgresSizing: '10k', slices: { evaluator: factor * tier.evaluator, realtime: factor * tier.realtime } });
  assert.equal(up.status, 0, up.error);
});

test('K above core\'s slice limit refuses at render, naming the limit; at the limit every K-sized environment value fits one exec string', () => {
  for (const role of ['evaluator', 'realtime']) {
    const over = render({ slices: { [role]: SLICE_LIMIT + 1 } });
    assert.notEqual(over.status, 0, role);
    assert.match(over.error, new RegExp('slices.' + role + ' must be an integer 1..' + SLICE_LIMIT));
  }
  // The longest namespace (63) at K = the slice limit: the route map and the peer list are the K-sized values.
  const namespace = 'n'.repeat(63);
  const r = render({ namespace, slices: { evaluator: 2, realtime: SLICE_LIMIT }, postgresMaxConnections: null });
  if (r.status !== 0 && /max_connections|connection budget/.test(r.error)) {
    // The budget is a separate derived bound; give it room so this check reads only the environment.
    const big = render({ namespace, slices: { evaluator: 2, realtime: SLICE_LIMIT }, postgresMaxConnections: 10000 });
    assert.equal(big.status, 0, big.error);
    return check(big);
  }
  assert.equal(r.status, 0, r.error);
  check(r);
  function check (rendered) {
    let largest = 0;
    for (const c of containersOf(rendered.value)) for (const row of c.env || []) {
      if (typeof row.value !== 'string') continue;
      const bytes = Buffer.byteLength(row.name + '=' + row.value) + 1;
      largest = Math.max(largest, bytes);
      assert.ok(bytes <= MAX_ARG_STRLEN, row.name + ' is ' + bytes + ' bytes');
    }
    assert.ok(largest > 100000, 'the K-sized values were rendered (' + largest + ')');
  }
});

test('the binding\'s slice limit equals core\'s MAX_MEMBERS, and the schema carries it', { skip: !core && 'NS_TEST_CORE unset' }, () => {
  const { MAX_MEMBERS } = require(path.join(core, 'lib/pool-membership/slice'));
  assert.equal(SLICE_LIMIT, MAX_MEMBERS);
  const schema = JSON.parse(fs.readFileSync(path.join(root, 'inputs.schema.json'), 'utf8'));
  assert.deepEqual([schema.properties.slices.properties.evaluator.maximum, schema.properties.slices.properties.realtime.maximum], [MAX_MEMBERS, MAX_MEMBERS]);
});
