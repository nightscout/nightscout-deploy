'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');
const vm = require('node:vm');
const { test } = require('node:test');
const staticOwnership = require('./static-ownership');
const { bucket, RULE } = require('../../lib/pool-membership/slice');
// The socket-edge process and its reader tests moved to core (tests/serve-socket-edge.test.js); the Compose planner stays.

const tenant = index => '11111111-1111-4111-8111-' + String(index).padStart(12, '0');

test('rendered map routes canonical IDs with the exact core slice and rejects the old short hash', () => {
  const modulePath = require.resolve('./static-ownership');
  const original = fs.readFileSync(modulePath, 'utf8');
  const ablation = original.replace('upstreams[bucket(tenant, expectedCount)]',
    "upstreams[require('node:crypto').createHash('sha256').update(tenant).digest().readUInt32BE(0) % expectedCount]");
  assert.notEqual(ablation, original);
  const broken = { exports: {} };
  vm.runInThisContext('(function(require,module){' + ablation + '\n})', {filename: modulePath})(createRequire(modulePath), broken);

  function verify(implementation) {
    for (const k of [1, 2, 3, 7, 8, 9, 32, 42]) {
      const document = implementation.plan(k, 2).routes;
      assert.equal(document.rule, RULE);
      const routing = implementation.load({ [staticOwnership.MAP]: JSON.stringify(document), NS_REALTIME_STATIC_COUNT: String(k) });
      for (let i = 0; i < 256; i++) {
        assert.equal(routing.route(tenant(i)).consumerOrigin, document.upstreams[bucket(tenant(i), k)], 'EDGE_CORE_BUCKET_PARITY');
      }
    }
  }
  verify(staticOwnership);
  assert.throws(() => verify(broken.exports), /EDGE_CORE_BUCKET_PARITY/);
  verify(staticOwnership);
  // The socket-edge loads the Kubernetes map (realtime-k<K>-<i>, the binding's Pod names) under the longest namespace and
  // refuses a malformed count or one that disagrees with the map (K above core's slice limit: the next test).
  const longest = { version: 1, rule: RULE, count: 42, upstreams: Array.from({ length: 42 }, (_, i) => 'http://realtime-k42-' + i + '.realtime-peers.' + 'n'.repeat(63) + '.svc:19003/') };
  assert.equal(staticOwnership.load({ [staticOwnership.MAP]: JSON.stringify(longest), NS_REALTIME_STATIC_COUNT: '42' }).route(tenant(0)).consumerOrigin, longest.upstreams[bucket(tenant(0), 42)]);
  for (const count of ['0', '43', '09', '9x', ''])
    assert.throws(() => staticOwnership.load({ [staticOwnership.MAP]: JSON.stringify(longest), NS_REALTIME_STATIC_COUNT: count }), /STATIC_REALTIME_ROUTE_MAP/);
  assert.throws(() => staticOwnership.plan(0, 1), /STATIC_OWNERSHIP_COUNT/);
  const good = staticOwnership.plan(2, 1).routes;
  assert.throws(() => staticOwnership.compile(good, 1), /STATIC_REALTIME_ROUTE_MAP/);
  const routes = staticOwnership.compile(good, 2);
  assert.throws(() => routes.route('11111111-1111-4111-A111-111111111111'), /Canonical tenant id/);
  assert.equal(staticOwnership.load({NS_REALTIME_STATIC_COUNT:'2',[staticOwnership.MAP]:JSON.stringify(good)})
    .route(tenant(0)).consumerOrigin, good.upstreams[bucket(tenant(0), 2)]);
});

// Slice counts follow the inputs (C5(6), 2026-12-04): the loader and the planner take any K core's slice function
// takes (lib/pool-membership/slice.js MAX_MEMBERS) and nothing above it; no fixed K or map-size constant of their own.
test('the loader and the planner follow K: 43, 64 and core\'s slice limit load under the longest namespace; above it refuses', () => {
  const { MAX_MEMBERS } = require('../../lib/pool-membership/slice');
  const map = k => ({ version: 1, rule: RULE, count: k, upstreams: Array.from({ length: k }, (_, i) => 'http://realtime-k' + k + '-' + i + '.realtime-peers.' + 'n'.repeat(63) + '.svc:1339/') });
  for (const k of [43, 64, MAX_MEMBERS]) {
    const document = map(k);
    const routing = staticOwnership.load({ [staticOwnership.MAP]: JSON.stringify(document), NS_REALTIME_STATIC_COUNT: String(k) });
    for (let i = 0; i < 64; i++) assert.equal(routing.route(tenant(i)).consumerOrigin, document.upstreams[bucket(tenant(i), k)], 'K ' + k);
    const planned = staticOwnership.plan(k, 2);
    assert.equal(planned.count, k); assert.equal(planned.routes.upstreams.length, k);
  }
  assert.throws(() => staticOwnership.plan(MAX_MEMBERS + 1, 1), /STATIC_OWNERSHIP_COUNT/);
  const over = map(MAX_MEMBERS + 1);
  assert.throws(() => staticOwnership.load({ [staticOwnership.MAP]: JSON.stringify(over), NS_REALTIME_STATIC_COUNT: String(MAX_MEMBERS + 1) }), /STATIC_REALTIME_ROUTE_MAP/);
});

test('Compose expansion renders stable K1/K2 owners and N1/N2 upstreams and refuses mixed ordinal/count', () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-static-compose-'));
  const base = path.join(__dirname, 'compose.yaml');
  const nginx = fs.readFileSync(path.join(__dirname, 'nginx.compose.conf'), 'utf8');
  try {
    for (const [k, n] of [[1, 1], [2, 1], [2, 2]]) {
      const {selected, compose, api, nginx: renderedNginx} = staticOwnership.render(k, n, base, nginx);
      const workerFile = path.join(workspace, 'workers.yaml'), apiFile = path.join(workspace, 'api.yaml');
      fs.writeFileSync(workerFile, compose);
      fs.writeFileSync(apiFile, api);
      const config = JSON.parse(execFileSync('docker', ['compose', '--project-name', 'ns-static-shape-test',
        '--profile', staticOwnership.PROFILE, '--profile', 'ops', '-f', base, '-f', apiFile, '-f', workerFile, 'config', '--format', 'json'], {
        encoding: 'utf8', timeout: 10000, env: {PATH:process.env.PATH, NS_DEMO_STATE:workspace,
          NS_SOURCE_COMMIT:'a'.repeat(40), NS_DEPLOY_COMMIT:'b'.repeat(40), NS_TRUST_PROXY:'10.0.0.0/8'}
      }));
      const { services } = config;
      staticOwnership.validateCompose(config, selected);
      for (const worker of selected.realtime) {
        assert.deepEqual(selected.applicationEnvironment[worker.service], {NS_SLICE_ORDINAL:String(worker.ordinal),NS_SLICE_COUNT:String(k)});
      }
      for (const worker of selected.evaluator) {
        assert.deepEqual(JSON.parse(selected.applicationEnvironment[worker.service].NS_REALTIME_SLICE_PEERS),
          selected.realtime.map(peer => ({socket:peer.socketPath})));
      }
      require('./check-compose').checkNetworks(config);
      for (const worker of [...selected.evaluator, ...selected.realtime]) {
        assert.equal(services[worker.service].cpus, undefined);
        assert.equal(services[worker.service].mem_limit, undefined);
        assert(services[worker.service].volumes.some(volume => volume.target === '/run/ns-config' &&
          volume.source.endsWith('/' + worker.service) && volume.read_only === true));
      }
      assert.deepEqual(Object.keys(services.nginx.depends_on).sort(),
        [...selected.api.map(worker => worker.service), 'socket-edge', 'ui'].sort());
      assert.match(renderedNginx, n === 1 ? /server api:1337 resolve/ : /server api-internal:1337 resolve/);
      if (n > 1) for (const worker of selected.api) assert(services[worker.service].networks.backend.aliases.includes('api-internal'));
      assert.match(renderedNginx, /server socket-edge:1343 resolve/);
      const wrongCount = structuredClone(config);
      wrongCount.services['socket-edge'].environment.NS_REALTIME_STATIC_COUNT = k === 1 ? '2' : '1';
      assert.throws(() => staticOwnership.validateCompose(wrongCount, selected), /STATIC_REALTIME_COUNT_MISMATCH/);
      for (const [role, field] of [['evaluator', 'count'], ['realtime', 'ordinal']]) {
        const invalid = structuredClone(config);
        invalid.services[role].labels['org.nightscout.static-ownership.' + field] = k === 1 ? '2' : '1';
        assert.throws(() => staticOwnership.validateCompose(invalid, selected), /STATIC_OWNERSHIP_WORKER_MISMATCH/);
      }
      staticOwnership.validateCompose(config, selected);
    }
    for (const role of ['evaluator','realtime']) {
      const single = staticOwnership.plan(1, 1)[role][0], paired = staticOwnership.plan(2, 2)[role][0];
      assert.deepEqual(single, {...paired, count: 1}, 'ORDINAL_ZERO_STABLE_ACROSS_RESTART_LAYOUTS');
    }
  } finally {
    fs.rmSync(workspace, {recursive:true, force:true});
  }
});
