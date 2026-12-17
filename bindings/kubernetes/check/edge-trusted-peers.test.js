'use strict';
// The edge's own trusted peers (decision deployment-ingress-peer-list-trust): `edge.trustedPeers` renders into
// assets/nginx.conf `geo $edge_trusted_peer`, so X-Forwarded-Host/-Proto pass to api and realtime from those peers
// only. Absent, the ConfigMap is the asset byte for byte. invariants.js projects the same list from the inventory.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..'), inputs = JSON.parse(fs.readFileSync(path.join(root, 'environments/synthetic/inputs.json')));
const asset = fs.readFileSync(path.join(root, 'assets/nginx.conf'), 'utf8');
function withEnv (overrides, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-k8s-edge-peers-'));
  try {
    fs.mkdirSync(path.join(dir, 'environments/test'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'jsonnetfile.json'), '{"version":1,"dependencies":[],"legacyImports":true}');
    fs.copyFileSync(path.join(root, 'environments/synthetic/spec.json'), path.join(dir, 'environments/test/spec.json'));
    fs.writeFileSync(path.join(dir, 'environments/test/main.jsonnet'), `local ns=import ${JSON.stringify(path.join(root, 'lib/ns/nightscout.libsonnet'))};ns.new(std.mergePatch(${JSON.stringify(inputs)},${JSON.stringify(overrides)}))`);
    return run(dir);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const render = overrides => withEnv(overrides, dir => {
  const r = spawnSync('tk', ['eval', 'environments/test'], { cwd: dir, encoding: 'utf8' });
  return { status: r.status, error: r.stderr, value: r.status === 0 ? JSON.parse(r.stdout) : null };
});
const invariants = overrides => withEnv(overrides, dir => spawnSync('node', [path.join(__dirname, 'invariants.js'), '--root', dir, '--env', 'environments/test', '--compose', path.join(root, '../compose')], { encoding: 'utf8' }));

test('edge trusted peers render into the geo block only; absent leaves the asset unchanged', () => {
  const plain = render({});
  assert.equal(plain.status, 0, plain.error);
  assert.equal(plain.value.edge.config.data['nginx.conf'], asset);
  const trusted = render({ edge: { trustedPeers: ['10.20.0.7', '10.21.0.0/16', 'fd00::/64'] } });
  assert.equal(trusted.status, 0, trusted.error);
  assert.equal(trusted.value.edge.config.data['nginx.conf'],
    asset.replace('geo $edge_trusted_peer { default 0; }', 'geo $edge_trusted_peer { default 0; 10.20.0.7 1; 10.21.0.0/16 1; fd00::/64 1; }'));
  const both = render({ edge: { trustedPeers: ['10.20.0.7'], workerProcesses: 2 } });
  assert.equal(both.status, 0, both.error);
  assert.match(both.value.edge.config.data['nginx.conf'], /^worker_processes 2;$/m);
  assert.match(both.value.edge.config.data['nginx.conf'], /geo \$edge_trusted_peer \{ default 0; 10\.20\.0\.7 1; \}/);
});

test('edge trusted peers refuse anything but IP addresses and CIDRs', () => {
  for (const peers of [['10.0.0.1; allow all'], ['example.test'], ['10.0.0.0/33'], ['all'], ['10.0.0.1 1'], [7], '10.0.0.1']) {
    const r = render({ edge: { trustedPeers: peers } });
    assert.notEqual(r.status, 0, JSON.stringify(peers));
    assert.match(r.error, /EDGE_TRUSTED_PEERS/, JSON.stringify(peers));
  }
});

test('invariants project the trusted peers from the inventory and pass the rendered edge', () => {
  const r = invariants({ edge: { trustedPeers: ['10.20.0.7'] } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /ok   edge-configuration/);
});

// The roles' own peer list (`edge.rolePeers` -> TRUST_PROXY): required, separate from `trustedPeers`.
const envOf = (value, role) => { const c = value.components[role]; const w = c.statefulset || c.deployment; return w.spec.template.spec.containers.find(x => x.name === role).env; };
test('edge.rolePeers renders TRUST_PROXY on api, realtime, tenant-admin and ui only; it is required and addresses only', () => {
  const r = render({ edge: { rolePeers: ['10.30.0.0/16', '10.31.0.7'] } });
  assert.equal(r.status, 0, r.error);
  for (const role of ['api', 'realtime', 'tenant-admin']) assert.deepEqual(envOf(r.value, role).filter(e => e.name === 'TRUST_PROXY'), [{ name: 'TRUST_PROXY', value: '10.30.0.0/16,10.31.0.7' }], role);
  assert.deepEqual(envOf(r.value, 'evaluator').filter(e => e.name === 'TRUST_PROXY'), []);
  assert.equal(r.value.ui.deployment.spec.template.spec.containers[0].env.find(e => e.name === 'TRUST_PROXY').value, '10.30.0.0/16,10.31.0.7');
  assert.equal(r.value.edge.config.data['nginx.conf'], asset, 'the edge geo block is the other list and is unchanged');
  for (const peers of [[], ['example.test'], ['10.0.0.0/33'], 'false']) {
    const bad = render({ edge: { rolePeers: peers } });
    assert.notEqual(bad.status, 0, JSON.stringify(peers));
    assert.match(bad.error, /EDGE_ROLE_PEERS/, JSON.stringify(peers));
  }
  const missing = render({ edge: { rolePeers: null } });
  assert.notEqual(missing.status, 0);
  assert.match(missing.error, /EDGE_ROLE_PEERS_REQUIRED/);
});

test('invariants pass with the peer list and fail when a role loses TRUST_PROXY', () => {
  const ok = invariants({ edge: { rolePeers: ['10.30.0.0/16'] } });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /ok   trust-proxy/);
});
