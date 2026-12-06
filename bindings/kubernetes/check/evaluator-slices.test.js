'use strict';
// Offline render check for evaluator K (slices.evaluator, decision statefulset-ordinal-scaling).
// Each evaluator Pod reads its ordinal from its hostname (evaluator-k<K>-<i>) and K from
// NS_EVALUATOR_SLICES; evaluator i is the StatefulSet DNS name evaluator-k<K>-<i>.evaluator under the
// headless `evaluator` Service, and the slices must cover every tenant once.
// NS_TEST_CORE names a core tree with lib/pool-membership/slice (a `git archive` of the image's core commit).
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..'), inputs = JSON.parse(fs.readFileSync(path.join(root, 'environments/synthetic/inputs.json')));
const composeDir = path.resolve(root, '../compose/multitenant');
const core = process.env.NS_TEST_CORE;
const { checks, manifests } = require('./invariants');

function render (overrides) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-k8s-evaluator-'));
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
const env = (container, name) => (container.env || []).find(row => row.name === name);
const tenants = Array.from({ length: 2000 }, (_, i) => '00000000-0000-4000-8000-' + i.toString(16).padStart(12, '0'));
const evaluatorOf = value => value.components.evaluator.statefulset.spec.template.spec.containers.find(x => x.name === 'evaluator');

test('evaluator K=1: one Pod, entrypoint run directly, headless intake, explicit 1 equals the default', () => {
  const base = render({}), one = render({ slices: { evaluator: 1 } });
  assert.equal(base.status, 0, base.error); assert.equal(one.status, 0, one.error);
  assert.equal(JSON.stringify(one.value), JSON.stringify(base.value));
  const set = base.value.components.evaluator.statefulset, container = evaluatorOf(base.value);
  assert.equal(set.spec.replicas, 1); assert.equal(set.spec.serviceName, 'evaluator');
  assert.deepEqual(container.command, ['node', '--max-old-space-size=' + base.inventory.connectionBudget.evaluator.heapMiB, 'deploy/multitenant/entrypoint.js', 'evaluator']);
  assert.equal(env(container, 'NS_EVALUATOR_SLICES').value, '1');
  const intake = base.value.components.evaluator.intake;
  assert.equal(intake.metadata.name, 'evaluator'); assert.equal(intake.spec.clusterIP, 'None'); assert.equal(intake.spec.publishNotReadyAddresses, true);
  assert.equal(JSON.stringify(base.value).includes('NS_EVALUATOR_WORKERS'), false);
  const failed = checks(manifests(base.value), base.inventory, composeDir, {}).filter(r => r.failures.length);
  assert.deepEqual(failed, []);
});

// The evaluator K bound is core's slice limit (check/k-follows-render.test.js); malformed K still refuses.
test('evaluator K: zero and fractional K refuse', () => {
  for (const k of [0, 1.5]) {
    const r = render({ slices: { evaluator: k } });
    assert.notEqual(r.status, 0); assert.match(r.error, /slices.evaluator must be an integer 1..1024/);
  }
});

test('evaluator K=2,3,9,16,20,32: hostname ordinal and one K; the slices cover every tenant once', { skip: !core && 'NS_TEST_CORE unset' }, () => {
  const slice = require(path.join(core, 'lib/pool-membership/slice'));
  {
    for (const k of [2, 3, 9, 16, 20, 32]) {
      const r = render({ slices: { evaluator: k } });
      assert.equal(r.status, 0, r.error);
      const set = r.value.components.evaluator.statefulset, container = evaluatorOf(r.value);
      assert.equal(set.spec.replicas, k, 'replicas and K come from one value');
      assert.equal(env(container, 'NS_EVALUATOR_SLICES').value, String(k), 'K is one rendered environment value');
      assert.deepEqual(container.command, ['node', '--max-old-space-size=' + r.inventory.connectionBudget.evaluator.heapMiB, 'deploy/multitenant/entrypoint.js', 'evaluator'], 'no shell shim; one heap flag');
      for (const name of ['NS_PGSTREAM_EVALUATOR_SLICE', 'NS_PGSTREAM_RECEIVER_URL', 'NS_EVALUATOR_POD_INDEX', 'NS_SLICE_ORDINAL']) assert(!env(container, name), name);
      assert.equal(tenants.filter(slice.predicate(k, k)).length, 0, 'ordinal K owns nothing and is not refused');
      const owners = tenants.map(tenant => Array.from({ length: k }, (_, ordinal) => ordinal).filter(ordinal => slice.predicate(k, ordinal)(tenant)));
      assert(owners.every(list => list.length === 1), 'K=' + k + ': every tenant has exactly one owning Pod');
      assert.equal(new Set(owners.map(list => list[0])).size, k, 'K=' + k + ': every rendered Pod owns tenants');
      for (const extra of [k + 3, slice.MAX_MEMBERS - 1]) assert.equal(tenants.filter(slice.predicate(k, extra)).length, 0, 'K=' + k + ': ordinal ' + extra + ' owns nothing');
      assert.equal(r.value.networkPolicies.evaluatorIntake, undefined, 'no stream intake policy');
      const bootstrap = manifests(r.value).find(m => m.kind === 'Job' && (m.spec.template.spec.initContainers || []).some(x => x.name === 'bootstrap'));
      assert.equal(env(bootstrap.spec.template.spec.initContainers.find(x => x.name === 'bootstrap'), 'NS_EVALUATOR_WORKERS').value, String(k));
      const failed = checks(manifests(r.value), r.inventory, composeDir, {}).filter(x => x.failures.length);
      assert.deepEqual(failed, []);
    }
  }
});

test('two API processes route to two private writer-driven evaluator and realtime ordinals', () => {
  const selected = render({inputTransport: 'writer-driven', apiReplicas: 2, slices: {evaluator: 2, realtime: 2}});
  assert.equal(selected.status, 0, selected.error);
  const {value, inventory} = selected;
  const {components} = value;
  assert.equal(components.api.deployment.spec.replicas, 2);
  assert.equal(components.evaluator.statefulset.spec.replicas, 2);
  assert.equal(components.realtime.statefulset.spec.replicas, 2);
  assert.equal(components.evaluator.intake.spec.clusterIP, 'None');
  assert.equal(components.evaluator.intake.spec.ports[0].port, 19002);
  assert.equal(inventory.workloads.pgstream, undefined);
  assert.equal(inventory.documents.pgstream, undefined);
  assert.deepEqual(inventory.seed.environment, {NS_EVALUATOR_WORKERS: '2', NS_INPUT_TRANSPORT: 'writer-driven'});
  assert.doesNotMatch(JSON.stringify(value.postgres.statefulset.spec.template.spec.containers[0].args), /wal2json|wal_level=logical/);
  for (const role of ['api', 'tenant-admin', 'evaluator', 'realtime']) {
    const workload = components[role].deployment || components[role].statefulset;
    const container = workload.spec.template.spec.containers.find(x => x.name === role);
    assert.equal(env(container, 'NS_EVALUATOR_SLICE_URL').value, 'http://evaluator-k' + components.evaluator.statefulset.spec.replicas + '-{i}.evaluator:19002/');
    assert.equal(env(container, 'NS_REALTIME_SLICE_URL').value, 'http://realtime-k' + components.realtime.statefulset.spec.replicas + '-{i}.realtime-peers:19003/');
  }
  const failures = () => checks(manifests(value), inventory, composeDir, {}).filter(x => x.failures.length);
  assert.deepEqual(failures(), []);
  env(components.api.deployment.spec.template.spec.containers[0], 'NS_REALTIME_SLICES').value = '1';
  assert.ok(failures().some(x => x.failures.some(f => f.includes('writer target counts'))));
});

// DAY2-RESILIENCE: heap ceiling = floor(0.75 x memory limit) and limit = ceil(1.75 x request) for every long-running Node role;
// an authored request or limit moves both; the invariant memory-limits is red without the flag, over 0.75 x the limit, or without a limit.
test('evaluator heap ceiling invariant: green as rendered, red without the flag or with a heap above 0.75 x the limit', () => {
  const r = render({ tenantCount: 10000, apiReplicas: 2, slices: { evaluator: 8, realtime: 8 } });
  assert.equal(r.status, 0, r.error);
  const failing = value => checks(manifests(value), r.inventory, composeDir, {}).filter(x => x.failures.length).map(x => x.failures.join('; ')).join('\n');
  assert.equal(failing(r.value), '');
  const container = evaluatorOf(r.value), command = container.command;
  const request = Number(container.resources.requests.memory.slice(0, -2)), limit = Number(container.resources.limits.memory.slice(0, -2));
  assert.equal(limit, Math.ceil(1.75 * request));
  assert.equal(command[1], '--max-old-space-size=' + Math.floor(0.75 * limit));
  container.command = ['node', 'deploy/multitenant/entrypoint.js', 'evaluator'];
  assert.match(failing(r.value), /evaluator needs exactly one V8 heap ceiling flag right after node/, 'no flag: red');
  container.command = ['node', '--max-old-space-size=' + (Math.floor(0.75 * limit) + 1), 'deploy/multitenant/entrypoint.js', 'evaluator'];
  assert.match(failing(r.value), /V8 heap ceiling \d+ MiB is above 0.75 x its memory limit/, 'one MiB over: red');
  container.command = command;
  const kept = container.resources.limits;
  delete container.resources.limits;
  assert.match(failing(r.value), /evaluator needs a memory limit \(none\)/, 'no limit: red');
  container.resources.limits = kept;
  assert.equal(failing(r.value), '', 'restored');
  // An authored request moves the limit and the heap with it; an authored limit replaces the factor; a limit below the request refuses.
  const authored = render({ tenantCount: 10000, apiReplicas: 2, slices: { evaluator: 8, realtime: 8 }, resources: { evaluator: { requests: { memory: '11Gi' } } } });
  assert.equal(authored.status, 0, authored.error);
  const a = evaluatorOf(authored.value);
  assert.equal(a.resources.limits.memory, Math.ceil(1.75 * 11264) + 'Mi');
  assert.equal(a.command[1], '--max-old-space-size=' + Math.floor(0.75 * Math.ceil(1.75 * 11264)));
  assert.deepEqual(checks(manifests(authored.value), authored.inventory, composeDir, {}).filter(x => x.failures.length), []);
  const limited = render({ tenantCount: 10000, apiReplicas: 2, slices: { evaluator: 8, realtime: 8 }, resources: { evaluator: { limits: { memory: '9Gi' } } } });
  assert.equal(evaluatorOf(limited.value).command[1], '--max-old-space-size=' + Math.floor(0.75 * 9216));
  const below = render({ tenantCount: 10000, apiReplicas: 2, slices: { evaluator: 8, realtime: 8 }, resources: { evaluator: { limits: { memory: '1Gi' } } } });
  assert.notEqual(below.status, 0);
  assert.match(below.error, /limits\.memory 1Gi is below its memory request/);
});

test('realtime heap ceiling: 0.75 x its limit (1.75 x the tier request); no tier uses the busiest-slice line; red without the flag or over the limit', () => {
  const realtimeOf = value => value.components.realtime.statefulset.spec.template.spec.containers.find(x => x.name === 'realtime');
  const r = render({ tenantCount: 3000, apiReplicas: 2, postgresSizing: '3k' });
  assert.equal(r.status, 0, r.error);
  const plan = r.inventory.connectionBudget.realtime, container = realtimeOf(r.value);
  assert.equal(plan.memoryRequestMiB + 'Mi', container.resources.requests.memory, 'the plan reads the tier request');
  assert.equal(container.resources.requests.memory, '2000Mi');
  assert.equal(container.resources.limits.memory, '3500Mi');
  assert.deepEqual(container.command, ['node', '--max-old-space-size=2625', 'deploy/multitenant/entrypoint.js', 'realtime']);
  assert.equal(plan.heapMiB, 2625);
  assert.ok(!(container.env || []).some(e => e.name === 'NODE_OPTIONS'));
  // No tier: 400 + 5.7 x busiest slice (mean + 3 sd), rounded up to 100 MiB; soak s6's 200 tenants at K 2 gives 1,100 (measured 1,080).
  const none = render({ tenantCount: 200, apiReplicas: 2, slices: { evaluator: 1, realtime: 2 } });
  assert.equal(realtimeOf(none.value).resources.requests.memory, '1100Mi');
  assert.equal(realtimeOf(none.value).resources.limits.memory, '1925Mi');
  const failing = value => checks(manifests(value), r.inventory, composeDir, {}).filter(x => x.failures.length).map(x => x.failures.join('; ')).join('\n');
  assert.equal(failing(r.value), '');
  const command = container.command;
  container.command = ['node', 'deploy/multitenant/entrypoint.js', 'realtime'];
  assert.match(failing(r.value), /realtime runs the entrypoint directly with one V8 heap ceiling flag/, 'no flag: red');
  container.command = ['node', '--max-old-space-size=2626', 'deploy/multitenant/entrypoint.js', 'realtime'];
  assert.match(failing(r.value), /V8 heap ceiling 2626 MiB is above 0.75 x its memory limit 3500Mi/);
  container.command = command;
  container.resources.requests.memory = '5Gi';
  assert.match(failing(r.value), /needs a memory limit \(3500Mi\) at or above its request \(5Gi\)/);
});

test('evaluator K from the roster: ceil(tenantCount / evaluatorTenantsPerSlice), an authored slices.evaluator overrides it, K above the slice limit refuses', () => {
  const k = overrides => { const r = render(overrides); assert.equal(r.status, 0, r.error); return [r.inventory.slices.evaluator, r.value.components.evaluator.statefulset.spec.replicas, env(evaluatorOf(r.value), 'NS_EVALUATOR_SLICES').value, r.inventory.connectionBudget.evaluator.ownedPerSlice]; };
  // C5(3): the target is served tenants per slice; the slice count follows the roster.
  assert.deepEqual(k({ tenantCount: 3000, evaluatorTenantsPerSlice: 250 }), [12, 12, '12', 250]);
  assert.deepEqual(k({ tenantCount: 3001, evaluatorTenantsPerSlice: 250 }), [13, 13, '13', 231]);
  assert.deepEqual(k({ tenantCount: 10000, evaluatorTenantsPerSlice: 333 }), [31, 31, '31', 323]);
  assert.deepEqual(k({ tenantCount: 100, evaluatorTenantsPerSlice: 250 }), [1, 1, '1', 100]);
  // The operator override: an authored slices.evaluator wins over the target, including above the derived bound.
  assert.deepEqual(k({ tenantCount: 3000, evaluatorTenantsPerSlice: 250, slices: { evaluator: 3 } }), [3, 3, '3', 1000]);
  assert.deepEqual(k({ tenantCount: 10000, evaluatorTenantsPerSlice: 200, slices: { evaluator: 32 } }), [32, 32, '32', 313]);
  // Neither set: K = 1, as before.
  assert.deepEqual(k({ tenantCount: 3000 }), [1, 1, '1', 3000]);
  // C5(6), 2026-12-04: K follows the roster; only a derived K above core's slice limit refuses, naming the smallest target.
  assert.equal(render({ tenantCount: 10000, evaluatorTenantsPerSlice: 250 }).status, 0, 'K 40 renders');
  const refused = render({ tenantCount: 10000, evaluatorTenantsPerSlice: 9 });
  assert.notEqual(refused.status, 0);
  assert.match(refused.error, /derives evaluator K 1112, above core's slice limit 1024: the target must be at least 10/);
  for (const bad of [0, 2.5, '250']) assert.match(render({ tenantCount: 3000, evaluatorTenantsPerSlice: bad }).error, /evaluatorTenantsPerSlice must be null or a positive integer/);
  const schema = JSON.parse(fs.readFileSync(path.join(root, 'inputs.schema.json'), 'utf8'));
  assert.deepEqual([schema.properties.evaluatorTenantsPerSlice.type, schema.properties.evaluatorTenantsPerSlice.minimum], ['integer', 1]);
});
