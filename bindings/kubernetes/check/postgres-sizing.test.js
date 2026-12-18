'use strict';
// PostgreSQL sizing tiers (lib/ns/postgres-sizing.json) and PostgreSQL on its own node (postgresNode).
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..'), inputs = JSON.parse(fs.readFileSync(path.join(root, 'environments/synthetic/inputs.json')));
const tiers = require('../lib/ns/postgres-sizing.json').tiers;
function render (overrides) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-k8s-pgsizing-'));
  try {
    fs.mkdirSync(path.join(dir, 'environments/test'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'jsonnetfile.json'), '{"version":1,"dependencies":[],"legacyImports":true}');
    fs.copyFileSync(path.join(root, 'environments/synthetic/spec.json'), path.join(dir, 'environments/test/spec.json'));
    fs.writeFileSync(path.join(dir, 'environments/test/main.jsonnet'), `local ns=import ${JSON.stringify(path.join(root, 'lib/ns/nightscout.libsonnet'))};local r=ns.new(std.mergePatch(${JSON.stringify(inputs)},${JSON.stringify(overrides)}));r+{inventoryOut: r.inventory}`);
    const r = spawnSync('tk', ['eval', 'environments/test'], { cwd: dir, encoding: 'utf8', maxBuffer: 64 << 20 });
    return { status: r.status, error: r.stderr, value: r.status === 0 ? JSON.parse(r.stdout) : null };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const pgPod = m => m.postgres.statefulset.spec.template.spec;
const pgContainer = m => pgPod(m).containers.find(c => c.name === 'postgres');
const settingsOf = m => { const a = pgContainer(m).args, out = {}; for (let i = 0; i < a.length; i++) if (a[i] === '-c') { const [k, ...v] = a[i + 1].split('='); out[k] = v.join('='); } return out; };
const podSpecs = (value, out = []) => {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (['Deployment', 'StatefulSet', 'Job'].includes(value.kind) && value.metadata && value.spec?.template) out.push([value.metadata.name, value.spec.template.spec]);
    else for (const child of Object.values(value)) podSpecs(child, out);
  }
  return out;
};
const node = { nodeSelector: { 'doks.digitalocean.com/node-pool': 'synthetic-pg' }, taint: { key: 'nightscout.org/dedicated', value: 'postgres' } };
const shared = { nodeSelector: { 'doks.digitalocean.com/node-pool': 'synthetic-run' }, tolerations: [{ key: 'capacity', operator: 'Equal', value: 'plancap', effect: 'NoSchedule' }] };

test('no tier and no node: the render is unchanged (postgres keeps the image defaults and the shared placement)', () => {
  const base = render({});
  assert.equal(base.status, 0, base.error);
  assert.deepEqual(Object.keys(settingsOf(base.value)).sort(), ['max_connections', 'reserved_connections', 'shared_preload_libraries', 'track_io_timing']);
  assert.equal(base.value.inventoryOut.postgresSizing, undefined);
  assert.equal(base.value.inventoryOut.postgresNode, undefined);
});

test('no tier and no authored storage.postgres: the claim keeps the default size, never null', () => {
  const r = render({ storage: { mode: 'dynamic' }, profile: 'standard' });
  assert.equal(r.status, 0, r.error);
  assert.equal(r.value.postgres.statefulset.spec.volumeClaimTemplates[0].spec.resources.requests.storage, '1Gi');
  const authored = render({ storage: { mode: 'dynamic', postgres: '3Gi' }, profile: 'standard' });
  assert.equal(authored.status, 0, authored.error);
  assert.equal(authored.value.postgres.statefulset.spec.volumeClaimTemplates[0].spec.resources.requests.storage, '3Gi');
});

for (const name of Object.keys(tiers)) {
  test(`tier ${name}: settings, requests and claim reach postgres; explicit settings win`, () => {
    const t = tiers[name];
    const r = render({ postgresSizing: name, storage: { mode: 'dynamic' }, profile: 'standard', postgresSettings: { random_page_cost: '1.5' } });
    assert.equal(r.status, 0, r.error);
    const s = settingsOf(r.value);
    for (const [k, v] of Object.entries(t.settings)) assert.equal(s[k], k === 'random_page_cost' ? '1.5' : v, k);
    assert.equal(s.track_io_timing, 'on');
    const req = pgContainer(r.value).resources.requests;
    assert.equal(req.cpu, t.requests.cpu);
    assert.equal(req.memory, String(Number(t.requests.memory.slice(0, -2)) * 1024) + 'Mi');
    assert.equal(r.value.postgres.statefulset.spec.volumeClaimTemplates[0].spec.resources.requests.storage, t.claim);
    assert.equal(r.value.inventoryOut.postgresSizing.nodeSize, t.nodeSize);
    const authored = render({ postgresSizing: name, storage: { mode: 'dynamic', postgres: '7Gi' }, profile: 'standard', resources: { postgres: { requests: { cpu: '3' } } } });
    assert.equal(authored.status, 0, authored.error);
    assert.equal(authored.value.postgres.statefulset.spec.volumeClaimTemplates[0].spec.resources.requests.storage, '7Gi');
    assert.equal(pgContainer(authored.value).resources.requests.cpu, '3');
  });
}

test('every tier sets checkpoint_timeout to 30min (round-5 delta, maintainer 2026-11-30)', () => {
  for (const [name, t] of Object.entries(tiers)) {
    assert.equal(t.settings.checkpoint_timeout, '30min', name);
    const r = render({ postgresSizing: name, storage: { mode: 'dynamic' }, profile: 'standard' });
    assert.equal(r.status, 0, r.error);
    assert.ok(pgContainer(r.value).args.includes('checkpoint_timeout=30min'), name);
  }
});

test('a tier never sets a binding-owned server setting, and an unknown tier is refused', () => {
  for (const t of Object.values(tiers)) for (const k of ['max_connections', 'reserved_connections', 'shared_preload_libraries', 'track_io_timing']) assert.ok(!(k in t.settings), k);
  const r = render({ postgresSizing: '20k' });
  assert.notEqual(r.status, 0);
  assert.match(r.error, /postgresSizing must be null or one of/);
  const owned = render({ postgresSettings: { track_io_timing: 'off' } });
  assert.notEqual(owned.status, 0);
  assert.match(owned.error, /must not set/);
});

test('postgresNode: postgres alone gets the node selector and the NoSchedule toleration; every other workload keeps the shared placement', () => {
  const r = render({ placement: shared, postgresNode: node });
  assert.equal(r.status, 0, r.error);
  const pod = pgPod(r.value);
  assert.deepEqual(pod.nodeSelector, node.nodeSelector);
  assert.deepEqual(pod.tolerations, [...shared.tolerations, { key: node.taint.key, operator: 'Equal', value: node.taint.value, effect: 'NoSchedule' }]);
  const others = podSpecs(r.value).filter(([name]) => name !== 'postgres');
  assert.ok(others.length > 5);
  for (const [name, spec] of others) {
    assert.deepEqual(spec.nodeSelector, shared.nodeSelector, name);
    assert.ok(!(spec.tolerations || []).some(t => t.key === node.taint.key || (t.operator === 'Exists' && !t.key)), name + ' tolerates the postgres taint');
  }
  assert.deepEqual(r.value.inventoryOut.postgresNode, node);
});

test('postgresNode refuses any other workload that would tolerate the dedicated taint (red controls)', () => {
  const tol = { key: node.taint.key, operator: 'Equal', value: node.taint.value, effect: 'NoSchedule' };
  const viaWorkload = render({ placement: shared, postgresNode: node, placementByWorkload: { api: { tolerations: [tol] } } });
  assert.notEqual(viaWorkload.status, 0);
  assert.match(viaWorkload.error, /only postgres may tolerate the postgres node taint .*api/);
  const viaShared = render({ placement: { ...shared, tolerations: [...shared.tolerations, { operator: 'Exists' }] }, postgresNode: node });
  assert.notEqual(viaShared.status, 0);
  assert.match(viaShared.error, /placement.tolerations must not tolerate/);
  const both = render({ postgresNode: node, placementByWorkload: { postgres: { nodeSelector: { a: 'b' } } } });
  assert.notEqual(both.status, 0);
  assert.match(both.error, /choose one/);
  const pinned = render({ placement: { nodeName: 'synthetic-node' }, postgresNode: node });
  assert.notEqual(pinned.status, 0);
  assert.match(pinned.error, /placement.nodeName/);
  const noExecute = render({ postgresNode: { ...node, taint: { ...node.taint, effect: 'NoExecute' } } });
  assert.notEqual(noExecute.status, 0);
  assert.match(noExecute.error, /effect is always NoSchedule/);
});

// Parallel maintenance allocates dynamic shared memory in /dev/shm, beside the 1 GiB the binding plans
// for parallel query and hash joins: the binding plans max(1, max_parallel_maintenance_workers) x
// maintenance_work_mem (PostgreSQL's default of 2 workers when the settings do not name the count).
// Measured (lane L, 2026-11-23): at the 10k tier, VACUUM (PARALLEL 4) failed on the 1 GiB volume with
// "could not resize shared memory segment ... to 1073779488 bytes: No space left on device".
const pgMiB = v => { const m = /^(\d+)\s*(kB|MB|GB|TB)?$/.exec(v); assert.ok(m, 'unparsed ' + v); return Number(m[1]) * { kB: 1 / 1024, MB: 1, GB: 1024, TB: 1024 * 1024 }[m[2] || 'kB']; };
const shmMiB = m => { const v = pgPod(m).volumes.find(x => x.name === 'dshm'); assert.match(v.emptyDir.sizeLimit, /^\d+Mi$/); return Number(v.emptyDir.sizeLimit.slice(0, -2)); };
for (const name of Object.keys(tiers)) {
  test(`tier ${name}: /dev/shm holds a full maintenance segment above the 1 GiB for parallel query, and the request holds the volume`, () => {
    const r = render({ postgresSizing: name, storage: { mode: 'dynamic' }, profile: 'standard' });
    assert.equal(r.status, 0, r.error);
    const mwm = pgMiB(settingsOf(r.value).maintenance_work_mem);
    assert.ok(mwm >= 512, 'every tier sets maintenance_work_mem');
    const workers = Math.max(1, Number(settingsOf(r.value).max_parallel_maintenance_workers ?? 2));
    assert.equal(shmMiB(r.value), 1024 + workers * mwm, `${name}: /dev/shm is 1024MiB + ${workers} x maintenance_work_mem ${mwm}MiB`);
    const req = pgContainer(r.value).resources.requests.memory;
    assert.ok(Number(req.slice(0, -2)) >= shmMiB(r.value), 'the memory request holds the memory-backed volume');
  });
}

test('/dev/shm follows maintenance_work_mem (any PostgreSQL unit) times the maintenance workers; without one it stays 1 GiB', () => {
  for (const [value, expected] of [['4GB', 1024 + 2 * 4096], ['262144', 1024 + 2 * 256], ['300MB', 1024 + 2 * 300], ['524288kB', 1024 + 2 * 512]]) {
    const r = render({ postgresSettings: { maintenance_work_mem: value } });
    assert.equal(r.status, 0, r.error);
    assert.equal(shmMiB(r.value), expected, value);
  }
  for (const [workers, expected] of [['4', 1024 + 4 * 1024], ['1', 1024 + 1024], ['0', 1024 + 1024]]) {
    const r = render({ postgresSettings: { maintenance_work_mem: '1GB', max_parallel_maintenance_workers: workers } });
    assert.equal(r.status, 0, r.error);
    assert.equal(shmMiB(r.value), expected, workers + ' workers');
  }
  assert.match(render({ postgresSettings: { maintenance_work_mem: '1GB', max_parallel_maintenance_workers: 'many' } }).error, /max_parallel_maintenance_workers/);
  const base = render({});
  assert.equal(base.status, 0, base.error);
  assert.equal(shmMiB(base.value), 1024);
  const bad = render({ postgresSettings: { maintenance_work_mem: 'lots' } });
  assert.notEqual(bad.status, 0);
  assert.match(bad.error, /maintenance_work_mem/);
});

// Rulings 2026-12-02 (alignment 6af8c1b3e0 item 3; 82ea55e93f; d8f296a7a4, at least 2 slices per slice role) and the
// ready-bound rule (maintainer 2026-12-03: 20 s + busiest slice x 0.225 s within 90 s on 8168): 1k evaluator K 2,
// realtime K 5; 3k 6 / 13; 5k 9 / 21; 10k 17 / 42 (ladder ruling 2026-12-04), on g-8vcpu-32gb
// application nodes. An authored slices value or evaluatorTenantsPerSlice wins.
test('tier K defaults and per-slice requests: 1k 2/5, 3k 6/13, 5k 9/21, 10k 17/42; authored slices and evaluatorTenantsPerSlice win', () => {
  const env = (spec, role, name) => spec.containers.find(c => c.name === role).env.find(row => row.name === name);
  for (const [name, tenantCount, ek, rk, rtCpu, rtMem, evCpu, apiMem] of [['1k', 1000, 2, 5, '210m', '1800Mi', '1000m', '288Mi'], ['3k', 3000, 6, 13, '245m', '2000Mi', '1000m', '288Mi'], ['5k', 5000, 9, 21, '250m', '2100Mi', '1000m', '288Mi'], ['10k', 10000, 17, 42, '250m', '2100Mi', '1000m', '288Mi']]) {
    const r = render({ postgresSizing: name, tenantCount, storage: { mode: 'dynamic' }, profile: 'standard' });
    assert.equal(r.status, 0, r.error);
    assert.deepEqual(r.value.inventoryOut.slices, { evaluator: ek, realtime: rk }, name);
    assert.equal(r.value.inventoryOut.postgresSizing.appNodeSize, 'g-8vcpu-32gb');
    const rt = r.value.components.realtime.statefulset, ev = r.value.components.evaluator.statefulset;
    assert.equal(rt.spec.replicas, rk); assert.equal(ev.spec.replicas, ek);
    // Per-ordinal addresses: each StatefulSet (named <role>-k<K>) is governed by a headless Service, so Pod i is <role>-k<K>-<i>.<service>.
    assert.equal(rt.spec.serviceName, 'realtime-peers'); assert.equal(ev.spec.serviceName, 'evaluator');
    assert.equal(r.value.components.realtime.peers.spec.clusterIP, 'None');
    assert.equal(r.value.components.evaluator.intake.spec.clusterIP, 'None');
    assert.equal(env(rt.spec.template.spec, 'realtime', 'NS_SLICE_COUNT').value, String(rk));
    assert.equal(env(rt.spec.template.spec, 'realtime', 'NS_SLICE_ORDINAL').valueFrom.fieldRef.fieldPath, "metadata.labels['apps.kubernetes.io/pod-index']");
    assert.equal(env(ev.spec.template.spec, 'evaluator', 'NS_EVALUATOR_SLICES').value, String(ek));
    const peers = JSON.parse(env(ev.spec.template.spec, 'evaluator', 'NS_REALTIME_SLICE_PEERS').value);
    assert.deepEqual(peers.map(p => p.url), Array.from({ length: rk }, (_, i) => 'http://realtime-k' + rk + '-' + i + '.realtime-peers.' + inputs.namespace + '.svc:19003/'));
    const edge = r.value.socketEdge.deployment.spec.template.spec.containers[0];
    assert.equal(edge.env.find(row => row.name === 'NS_REALTIME_STATIC_COUNT').value, String(rk));
    assert.equal(JSON.parse(edge.env.find(row => row.name === 'NS_REALTIME_STATIC_ROUTE_MAP').value).upstreams.length, rk);
    // Per-slice requests at the ruled slice size; requests only, no CPU limit.
    const rtc = rt.spec.template.spec.containers.find(c => c.name === 'realtime'), evc = ev.spec.template.spec.containers.find(c => c.name === 'evaluator');
    assert.deepEqual([rtc.resources.requests.cpu, rtc.resources.requests.memory], [rtCpu, rtMem]);
    // One core per evaluator pod: it is single-threaded and soak-measured 0.65-0.98 core at 500 tenants per slice (3k, 6 slices).
    assert.equal(evc.resources.requests.cpu, evCpu);
    // Limit 1.75 x request and heap 0.75 x limit on every long-running Node role (DAY2-RESILIENCE); the CPU is never limited.
    const mib = q => Number(q.slice(0, -2)), heapOf = c => Number(c.command[1].split('=')[1]);
    for (const c of [rtc, evc]) {
      assert.equal(c.resources.limits.memory, Math.ceil(1.75 * mib(c.resources.requests.memory)) + 'Mi', name + ' ' + c.name + ' limit');
      assert.equal(heapOf(c), Math.floor(0.75 * mib(c.resources.limits.memory)), name + ' ' + c.name + ' heap');
      assert.equal(c.resources.limits.cpu, undefined);
    }
    // api memory = 288 MiB on every api Pod at every tier (no per-tenant api state since X-1; DEPLOY-READINESS); limit and heap by the same rule.
    const apic = r.value.components.api.deployment.spec.template.spec.containers.find(c => c.name === 'api');
    assert.equal(apic.resources.requests.memory, apiMem, name + ' api memory');
    assert.equal(apic.resources.limits.memory, Math.ceil(1.75 * mib(apiMem)) + 'Mi');
    assert.equal(heapOf(apic), Math.floor(0.75 * mib(apic.resources.limits.memory)));
    const authored = render({ postgresSizing: name, tenantCount, slices: { realtime: 1, evaluator: 1 }, resources: { realtime: { requests: { memory: '3Gi' } } } });
    assert.equal(authored.status, 0, authored.error);
    assert.deepEqual(authored.value.inventoryOut.slices, { evaluator: 1, realtime: 1 });
    const authoredRt = authored.value.components.realtime.statefulset.spec.template.spec.containers.find(c => c.name === 'realtime');
    assert.deepEqual([authoredRt.resources.requests.cpu, authoredRt.resources.requests.memory], [rtCpu, '3Gi'], 'authored resources win per field');
    assert.equal(authoredRt.resources.limits.memory, '5376Mi', 'the limit follows the authored request: 1.75 x 3072');
    assert.equal(heapOf(authoredRt), 4032);
    const authoredApi = render({ postgresSizing: name, tenantCount, resources: { api: { requests: { memory: '1408Mi' } } } });
    assert.equal(authoredApi.status, 0, authoredApi.error);
    assert.equal(authoredApi.value.components.api.deployment.spec.template.spec.containers.find(c => c.name === 'api').resources.requests.memory, '1408Mi', 'an authored api request wins');
    const target = render({ postgresSizing: name, tenantCount, evaluatorTenantsPerSlice: tenantCount });
    assert.equal(target.status, 0, target.error);
    assert.deepEqual(target.value.inventoryOut.slices, { evaluator: 1, realtime: rk });
  }
});
