'use strict';
// The connection budget counts the ui and the socket-edge (BF-262: the ui opens the registry pool and the tenant
// settings reader, 2 + 2; socket-edge opens the registry pool, 2; core serve/ui-registry.js:66,81). Before this the
// rendered max_connections left them out.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..'), inputs = JSON.parse(fs.readFileSync(path.join(root, 'environments/synthetic/inputs.json')));
function budget (overrides) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-k8s-connbudget-'));
  try {
    fs.mkdirSync(path.join(dir, 'environments/test'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'jsonnetfile.json'), '{"version":1,"dependencies":[],"legacyImports":true}');
    fs.copyFileSync(path.join(root, 'environments/synthetic/spec.json'), path.join(dir, 'environments/test/spec.json'));
    fs.writeFileSync(path.join(dir, 'environments/test/main.jsonnet'), `local ns=import ${JSON.stringify(path.join(root, 'lib/ns/nightscout.libsonnet'))};ns.new(std.mergePatch(${JSON.stringify(inputs)},${JSON.stringify(overrides)})).inventory.connectionBudget`);
    const r = spawnSync('tk', ['eval', 'environments/test'], { cwd: dir, encoding: 'utf8', maxBuffer: 64 << 20 });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const sum = b => Object.entries(b.pods).reduce((s, [r, n]) => s + n * b.perPod[r], 0);
const NO_TRANSIENT = ['ui', 'socket-edge'];

test('ui holds 4 and one socket-edge Pod per realtime slice holds 2 each; the budget sums them', () => {
  const b = budget({ tenantCount: 3000, slices: { evaluator: 6, realtime: 13 }, apiReplicas: 2, pools: { api: 8 }, postgresSizing: '3k' });
  assert.equal(b.perPod.ui, 4);
  assert.equal(b.perPod['socket-edge'], 2);
  assert.equal(b.pods.ui, 1);
  assert.equal(b.pods['socket-edge'], 13);
  assert.equal(b.poolConnections, sum(b));
  assert.equal(b.transient, 3 * Object.entries(b.pods).filter(([r]) => !NO_TRANSIENT.includes(r)).reduce((s, [, n]) => s + n, 0), 'ui and socket-edge hold no health client');
  assert.equal(b.budget, b.poolConnections + b.transient + b.superuserReserved + b.clinicalReserved);
  // 3k tier: max_connections is the budget at twice the tier K (realtime 26 -> 16 socket-edge replicas at most).
  assert.ok(b.maxConnections >= b.budget);
  assert.equal(b.maxConnections, b.maxConnectionsReference);
});

test('socket-edge replicas follow socketEdge.replicas; none when realtime K is 1', () => {
  const base = { tenantCount: 200, slices: { evaluator: 1, realtime: 2 }, apiReplicas: 2, pools: { api: 8 } };
  assert.equal(budget(base).pods['socket-edge'], 2);
  assert.equal(budget({ ...base, socketEdge: { replicas: 3 } }).pods['socket-edge'], 3);
  const one = budget({ ...base, slices: { evaluator: 1, realtime: 1 } });
  assert.equal(one.pods['socket-edge'], 0);
  assert.equal(one.pods.ui, 1);
});
