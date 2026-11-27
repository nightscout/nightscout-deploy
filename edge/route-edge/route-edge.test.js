'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const { once } = require('node:events');
const { create } = require('./route-edge');

const listen = async server => { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return server.address().port; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Stub upstream: answers with its label and the Host and X-Forwarded-For it received; accepts upgrades and records their sockets.
async function stub(label) {
  const s = { label, upgrades: [], closed: 0 };
  s.server = http.createServer((req, res) => res.end(JSON.stringify({ label, host: req.headers.host, xff: req.headers['x-forwarded-for'] || null, forwarded: req.headers.forwarded || null })));
  s.server.on('upgrade', (req, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    s.upgrades.push(socket); socket.on('end', () => { s.closed++; socket.destroy(); }); socket.on('error', () => {});
  });
  s.port = await listen(s.server); s.url = 'http://127.0.0.1:' + s.port;
  return s;
}
// Fake controller: serves whatever `state` holds; `down` makes it drop connections.
async function controller() {
  const c = { state: { generation: 1, routes: [] }, down: false, hits: 0 };
  c.server = http.createServer((req, res) => {
    c.hits++;
    if (c.down) return req.socket.destroy();
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(c.state));
  });
  c.port = await listen(c.server); c.url = 'http://127.0.0.1:' + c.port + '/v1/migration/routes';
  return c;
}
function get(port, host) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/api/v1/status', headers: { host, forwarded: 'for=evil', 'x-forwarded-for': '6.6.6.6' }, agent: false }, res => {
      let b = ''; res.on('data', d => { b += d; }); res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(b) }); } catch { resolve({ status: res.statusCode, body: null }); } });
    }).on('error', reject);
  });
}
async function openSocket(port, host) {
  const sock = net.connect(port, '127.0.0.1'); await once(sock, 'connect');
  sock.write('GET /socket.io/?EIO=4&transport=websocket HTTP/1.1\r\nHost: ' + host + '\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
  const [first] = await once(sock, 'data'); assert.match(String(first), /^HTTP\/1.1 101/);
  sock.closedFlag = false; sock.on('close', () => { sock.closedFlag = true; }); sock.on('error', () => {});
  return sock;
}
const A = 'a.example.test', B = 'b.example.test';
const route = (hostname, active, legacy_upstream) => ({ hostname, active, legacy_upstream, tenant: 't-' + hostname });

async function rig(edgeOptions = {}) {
  const [legA, legB, mt] = await Promise.all([stub('legacy-a'), stub('legacy-b'), stub('multitenant')]);
  const ctl = await controller();
  ctl.state = { generation: 1, routes: [route(A, 'legacy', legA.url), route(B, 'legacy', legB.url)] };
  const edge = create({ controllerUrl: ctl.url, multitenantUpstream: mt.url, pollMs: 50, ...edgeOptions });
  const port = await edge.start(0, '127.0.0.1');
  const close = async () => { await edge.stop(); for (const x of [legA, legB, mt]) { x.server.close(); x.upgrades.forEach(s => s.destroy()); } ctl.server.close(); ctl.server.closeAllConnections(); };
  return { legA, legB, mt, ctl, edge, port, close };
}

// The flip gate: flip A only; A's upstream changes and its sockets close; B is untouched; multitenant sees the public host.
async function flipGate(r) {
  const sockA = await openSocket(r.port, A), sockB = await openSocket(r.port, B);
  assert.equal((await get(r.port, A)).body.label, 'legacy-a');
  assert.equal((await get(r.port, B)).body.label, 'legacy-b');
  r.ctl.state = { generation: 2, routes: [route(A, 'multitenant', r.legA.url), route(B, 'legacy', r.legB.url)] };
  await r.edge.poll(); await sleep(100);
  const a = await get(r.port, A), b = await get(r.port, B);
  assert.equal(a.body.label, 'multitenant', 'A now served by multitenant');
  assert.equal(a.body.host, A, 'multitenant receives the public host');
  assert.equal(b.body.label, 'legacy-b', 'B still on its legacy upstream');
  assert.equal(sockA.closedFlag, true, 'socket to A old upstream closed');
  assert.equal(r.legA.closed, 1, 'old upstream saw its socket close');
  assert.equal(sockB.closedFlag, false, 'B socket untouched');
  assert.equal(r.legB.closed, 0, 'B upstream socket untouched');
  sockB.destroy();
}

test('gate: flipping one hostname changes only that hostname', async () => {
  const r = await rig(); try { await flipGate(r); } finally { await r.close(); }
});

test('red control: a flip that rewrites every route fails the gate', async () => {
  const r = await rig({ changed: () => true }); // mutant: every hostname treated as flipped
  try { await assert.rejects(flipGate(r), /B socket untouched|untouched/); } finally { await r.close(); }
});

test('unreachable controller keeps the last applied generation and keeps serving', async () => {
  const r = await rig();
  try {
    assert.equal(r.edge.generation(), 1);
    r.ctl.down = true;
    for (let i = 0; i < 3; i++) await r.edge.poll();
    assert.ok(r.edge.status.failures >= 3);
    assert.equal(r.edge.generation(), 1);
    assert.equal((await get(r.port, A)).body.label, 'legacy-a');
    r.ctl.down = false; r.ctl.state = { generation: 3, routes: [route(A, 'multitenant', r.legA.url), route(B, 'legacy', r.legB.url)] };
    await r.edge.poll();
    assert.equal(r.edge.generation(), 3);
    assert.equal((await get(r.port, A)).body.label, 'multitenant');
  } finally { await r.close(); }
});

test('a malformed or older generation is not applied, even partly', async () => {
  const r = await rig();
  try {
    r.ctl.state = { generation: 5, routes: [route(A, 'multitenant', null), { hostname: B, active: 'legacy', legacy_upstream: 'not a url' }] };
    await r.edge.poll();
    assert.equal(r.edge.generation(), 1);
    assert.equal((await get(r.port, A)).body.label, 'legacy-a');
    r.ctl.state = { generation: 0, routes: [route(A, 'multitenant', null)] };
    await r.edge.poll();
    assert.equal(r.edge.generation(), 1);
  } finally { await r.close(); }
});

test('lookups come from memory: requests never call the controller; forwarded headers are replaced', async () => {
  const r = await rig();
  try {
    const hits = r.ctl.hits; r.edge.status.polls = 0;
    const res = await get(r.port, A);
    for (let i = 0; i < 20; i++) await get(r.port, B);
    assert.ok(r.ctl.hits - hits <= 3, 'only the background poll talks to the controller');
    assert.equal(res.body.forwarded, null);
    assert.equal(res.body.xff, '127.0.0.1');
    assert.equal((await get(r.port, 'unknown.example.test')).status, 404);
  } finally { await r.close(); }
});
