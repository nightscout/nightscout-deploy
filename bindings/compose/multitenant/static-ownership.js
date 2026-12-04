'use strict';

// Prospective Compose planner. Serving-role admission and producer bindings are
// supplied by the selected application revision before this plan can be used.
const { bucket, RULE } = require('../../lib/pool-membership/slice');
const replicas = require('./replicas');
const MAP = 'NS_REALTIME_STATIC_ROUTE_MAP';
const PROFILE = 'static-ownership-plan';
// Realtime K is 1..42 (C5(6); ruling 2026-12-02 raised it from 8, amended 2026-12-04 to 42 for the 5k -> 10k
// ladder). The Compose selection (realtime-workers.js) keeps its own workstation bound of 8.
const MAX_WORKERS = 42;
// The Kubernetes route map (upstreams realtime-k<K>-<i>.realtime-peers.<namespace>.svc) at K 42 under a
// 63-character namespace is 4,883 bytes.
const MAX_MAP_BYTES = 5120;

function count(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_WORKERS) throw new TypeError('STATIC_OWNERSHIP_COUNT');
  return value;
}

// A routed origin must name one container. Service names are ordinal + 1
// (`realtime`, `realtime-2`, ...) while each container's hostname is its
// ordinal (writer-driven.js: `realtime-0`, `realtime-1`, ...), so `realtime-2`
// resolves to two containers (L-RTK6, measured). Realtime upstreams use the
// ordinal peer alias `realtime-<i>.realtime-peers` (writer-driven.js), the
// Kubernetes Pod DNS name's shape.
function workers(role, k, port, peers) {
  return Array.from({length: k}, (_, ordinal) => {
    const service = ordinal === 0 ? role : role + '-' + (ordinal + 1);
    const id = role + '-' + (ordinal + 1);
    return { count: k, ordinal, service, id, socketPath: '/run/ns-ipc/' + id + '.sock',
      origin: 'http://' + (peers ? role + '-' + ordinal + '.' + peers : service) + ':' + port + '/' };
  });
}

function plan(k, apiReplicas) {
  count(k);
  const n = replicas.count({ NS_API_REPLICAS: String(apiReplicas) });
  const realtime = workers('realtime', k, 1339, 'realtime-peers'), evaluator = workers('evaluator', k, 19913);
  const peers = JSON.stringify(realtime.map(worker => ({socket: worker.socketPath})));
  const applicationEnvironment = Object.fromEntries([
    ...realtime.map(worker => [worker.service, {NS_SLICE_ORDINAL: String(worker.ordinal), NS_SLICE_COUNT: String(k)}]),
    ...evaluator.map(worker => [worker.service, {NS_REALTIME_SLICE_PEERS: peers}])
  ]);
  return { count: k, rule: RULE, evaluator, realtime, api: replicas.instances(n), applicationEnvironment,
    routes: { version: 1, rule: RULE, count: k, upstreams: realtime.map(worker => worker.origin) } };
}

function compile(value, expectedCount) {
  if (!value || Object.keys(value).sort().join(',') !== 'count,rule,upstreams,version' ||
      value.version !== 1 || value.rule !== RULE || value.count !== count(expectedCount) ||
      !Array.isArray(value.upstreams) || value.upstreams.length !== expectedCount ||
      new Set(value.upstreams).size !== expectedCount) throw new TypeError('STATIC_REALTIME_ROUTE_MAP');
  const upstreams = value.upstreams.map(origin => {
    if (typeof origin !== 'string') throw new TypeError('STATIC_REALTIME_ROUTE_MAP');
    const url = new URL(origin);
    if (url.href !== origin || url.protocol !== 'http:' || url.username || url.password ||
        url.pathname !== '/' || url.search || url.hash || Number(url.port) < 1024) throw new TypeError('STATIC_REALTIME_ROUTE_MAP');
    return origin;
  });
  return Object.freeze({
    route(tenant) { return { consumerOrigin: upstreams[bucket(tenant, expectedCount)] }; }
  });
}

function load(source) {
  const raw = source[MAP];
  const k = source.NS_REALTIME_STATIC_COUNT;
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > MAX_MAP_BYTES ||
      typeof k !== 'string' || !/^[1-9][0-9]?$/.test(k) || Number(k) > MAX_WORKERS) throw new TypeError('STATIC_REALTIME_ROUTE_MAP');
  // Upstreams are the owners in ordinal order: Compose service names, or Kubernetes Pod DNS names.
  return compile(JSON.parse(raw), Number(source.NS_REALTIME_STATIC_COUNT));
}

function validateCompose(config, selected) {
  const services = config.services;
  const expected = [...selected.evaluator, ...selected.realtime];
  const actual = Object.keys(services).filter(name => /^(?:evaluator|realtime)(?:-\d+)?$/.test(name));
  if (actual.length !== expected.length) throw new TypeError('STATIC_OWNERSHIP_WORKER_ROSTER');
  for (const worker of expected) {
    const labels = services[worker.service]?.labels;
    if (!labels) throw new TypeError('STATIC_OWNERSHIP_WORKER_ROSTER');
    if (labels['org.nightscout.static-ownership.ordinal'] !== String(worker.ordinal) ||
        labels['org.nightscout.static-ownership.count'] !== String(selected.count)) {
      throw new TypeError('STATIC_OWNERSHIP_WORKER_MISMATCH');
    }
  }
  const edge = services['socket-edge']?.environment;
  if (edge?.NS_REALTIME_STATIC_COUNT !== String(selected.count)) throw new TypeError('STATIC_REALTIME_COUNT_MISMATCH');
  load(edge);
}

function render(k, n, composeFile, nginxTemplate) {
  const selected = plan(k, n);
  const lines = ['# Prospective shape. Requires selected native evaluator and realtime contracts.', 'services:'];
  for (const [role, instances] of Object.entries({evaluator: selected.evaluator, realtime: selected.realtime})) {
    for (const worker of instances) {
      lines.push('  ' + worker.service + ':', '    profiles: [' + PROFILE + ']');
      if (worker.ordinal !== 0) lines.push(
        '    extends: {file: ' + JSON.stringify(composeFile) + ', service: ' + role + '}',
        '    volumes:',
        '      - ${NS_DEMO_STATE}/' + worker.service + ':/run/ns-config:ro',
        '      - ${NS_DEMO_STATE}/ipc:/run/ns-ipc',
        '      - ${NS_DEMO_STATE}/tls/ca.crt:/run/ns-ca/ca.crt:ro'
      );
      lines.push('    labels:',
        '      org.nightscout.static-ownership.ordinal: "' + worker.ordinal + '"',
        '      org.nightscout.static-ownership.count: "' + worker.count + '"');
    }
  }
  lines.push('  socket-edge:', '    profiles: [' + PROFILE + ']',
    '    extends: {file: ' + JSON.stringify(composeFile) + ', service: ui}',
    '    command: [node, -r, ./deploy/multitenant/load-env.js, deploy/multitenant/socket-edge.js]',
    '    environment:', '      NS_REALTIME_STATIC_COUNT: "' + k + '"',
    '      ' + MAP + ': ' + JSON.stringify(JSON.stringify(selected.routes)),
    '    healthcheck:',
    '      test: [CMD, node, -e, "fetch(\'http://127.0.0.1:1343/healthz\').then(r=>{if(!r.ok)process.exitCode=1}).catch(()=>{process.exitCode=1})"]',
    '  nginx:', '    profiles: [' + PROFILE + ']', '    depends_on: !override',
    '      socket-edge: {condition: service_healthy}', '      ui: {condition: service_healthy}',
    ...selected.api.map(worker => '      ' + worker.service + ': {condition: service_healthy}'));
  return { selected, compose: lines.join('\n') + '\n', api: replicas.compose(selected.api.length, composeFile),
    nginx: require('./edge').render(nginxTemplate, {replicas: selected.api.length, realtime: true}) };
}

module.exports = { MAP, PROFILE, plan, compile, load, validateCompose, render };
