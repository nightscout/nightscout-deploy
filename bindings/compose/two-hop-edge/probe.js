'use strict';
// Two-hop edge lab client matrix (README.md). Runs inside the app image on the binding's edge network:
//   node probe.js <roster.json> <ca.crt> <out dir>
// For each route, tenant and client kind it measures a REST read, a REST write, the Socket.IO handshake on polling
// and on websocket, `authorize`, the first dataUpdate and one live update. It writes results.json and verdict.txt.
// No credential, sid or token is written: only statuses, codes and booleans.
const fs = require('node:fs'), http = require('node:http'), https = require('node:https'), path = require('node:path');
const WebSocket = require('/opt/app/node_modules/ws');
const [rosterFile, caFile, out] = process.argv.slice(2);
const roster = JSON.parse(fs.readFileSync(rosterFile, 'utf8'));
const ca = fs.readFileSync(caFile);
const TLS = process.env.TWO_HOP_TLS, EDGE = process.env.TWO_HOP_EDGE, EXPECT = process.env.TWO_HOP_EXPECT === 'pile' ? 'pile' : 'ruling';
// Whether the binding edge trusts hop 2 (two-hop.sh TWO_HOP_EDGE_TRUST): `lookup` and the `edge-subnet` red control do,
// so the forwarded routes deliver X-Forwarded-Host/Proto to the roles; `none` clears them as the first run's edge did.
const EDGE_TRUST = process.env.TWO_HOP_EDGE_TRUST || 'lookup';
const LIVE_MS = 45000, STEP_MS = 10000;

// Routes: where the client connects. The TLS listeners select the lookup's behaviour: Host rewritten to the internal
// name or kept public, and X-Forwarded-Host (public name) / X-Forwarded-Proto (https) sent or cleared.
const ROUTES = {
  direct: { secure: false, host: EDGE, port: 8080, hostHeader: 'registered', note: 'one hop: the binding edge over HTTP, Host = the registered name (diagnostic)' },
  // Spoof control: a client that is not the edge's trusted peer sends X-Forwarded-Host (another tenant's name) and
  // X-Forwarded-Proto. The edge must clear them, so every row matches `direct`.
  'direct-fwd': { secure: false, host: EDGE, port: 8080, hostHeader: 'registered', spoof: true, note: 'one hop from an untrusted peer with X-Forwarded-Host (the other tenant) and X-Forwarded-Proto https: the edge clears them (control)' },
  rewrite: { secure: true, host: TLS, port: 8443, hostHeader: 'public', note: 'TLS -> lookup (Host := internal name, no X-Forwarded-*) -> binding edge' },
  'rewrite-fwd': { secure: true, host: TLS, port: 8445, hostHeader: 'public', forwarded: true, note: 'TLS -> lookup (Host := internal name, X-Forwarded-Host/Proto public) -> binding edge' },
  keep: { secure: true, host: TLS, port: 8444, hostHeader: 'public', note: 'TLS -> lookup (public Host kept, no X-Forwarded-*) -> binding edge' },
  'keep-fwd': { secure: true, host: TLS, port: 8446, hostHeader: 'public', forwarded: true, note: 'TLS -> lookup (public Host kept, X-Forwarded-Host/Proto public) -> binding edge' }
};
// Tenants. Behind an operator's lookup chain multitenant registers only the internal name hop 2 sends (one); a direct
// deployment registers the public name (two). Hop 2 maps one.example.test -> t-0001.internal and
// two.example.test -> t-0002.internal; t-0002.internal is not registered.
const TENANTS = [
  { label: 'one', public: 'one.example.test', registered: 't-0001.internal', internalRegistered: true, publicRegistered: false },
  { label: 'two', public: 'two.example.test', registered: 'two.example.test', internalRegistered: false, publicRegistered: true }
].map(t => ({ ...t, row: roster.tenants.find(r => [...(r.hosts || []), r.internalHost, r.host].includes(t.registered)) }));
for (const t of TENANTS) if (!t.row) throw new Error('roster has no tenant for ' + t.registered);
const hostFor = (route, t) => route.hostHeader === 'registered' ? t.registered : t.public;
const originFor = (route, t) => (route.secure ? 'https://' : 'http://') + hostFor(route, t);
// Client kinds: a modern browser on the tenant's own page (Origin and Sec-Fetch-Site: same-origin), an old browser
// (Origin, no Sec-Fetch-*), a native client (neither), and browser requests from another page: same site, another
// site, and another site that sent no Origin.
const CLIENTS = {
  native: () => ({}),
  'browser-sfs': (route, t) => ({ origin: originFor(route, t), 'sec-fetch-site': 'same-origin' }),
  'browser-plain': (route, t) => ({ origin: originFor(route, t) }),
  'same-site': () => ({ origin: 'https://www.example.test', 'sec-fetch-site': 'same-site' }),
  'cross-origin': () => ({ origin: 'https://unrelated.example.test', 'sec-fetch-site': 'cross-site' }),
  'cross-no-origin': () => ({ 'sec-fetch-site': 'cross-site' })
};

const spoofFor = (route, t) => route.spoof ? { 'x-forwarded-host': TENANTS.find(x => x !== t).public, 'x-forwarded-proto': 'https' } : {};
function request(route, t, method, p, headers = {}, body) {
  const lib = route.secure ? https : http;
  headers = { ...spoofFor(route, t), ...headers };
  return new Promise(resolve => {
    const req = lib.request({ host: route.host, port: route.port, method, path: p, servername: route.secure ? t.public : undefined, ca, agent: false,
      headers: { host: hostFor(route, t), ...headers, ...(body ? { 'content-type': typeof body === 'string' ? 'text/plain;charset=UTF-8' : 'application/json' } : {}) },
      timeout: STEP_MS }, res => {
      let data = ''; res.setEncoding('utf8'); res.on('data', c => { data += c; }); res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })));
    req.on('error', e => resolve({ status: 0, error: e.code || e.message }));
    if (body) req.end(typeof body === 'string' ? body : JSON.stringify(body)); else req.end();
  });
}
// A short, credential-free description of a response body: a JSON code or message, or a short plain body.
function code(res) {
  if (res.error) return res.error;
  try {
    const j = JSON.parse(res.body);
    if (j && typeof j === 'object' && !Array.isArray(j)) { const c = j.code ?? j.error ?? j.message; return c === undefined ? undefined : String(c) + (j.message && j.code !== undefined ? ' ' + j.message : ''); }
  } catch { }
  const body = (res.body || '').trim();
  return body && body.length < 80 && !/[a-f0-9]{24}/.test(body) ? body : undefined;
}
const auth = t => t.row.dataToken ? { query: 'token=' + encodeURIComponent(t.row.dataToken), header: {} } : { query: '', header: { authorization: 'Bearer ' + t.row.jwt } };
// Sockets authorize with the data JWT, as the stock web client does after exchanging its access token
// (GET /api/v2/authorization/request/:accessToken). The raw legacy access token sent as `token` is refused by
// multitenant realtime (REALTIME_PRIME_REFUSED:REALTIME_CLIENT_DENIED, measured 2026-12-17).
const credential = t => ({ token: t.row.jwt });
// The raw legacy access token a native client (AndroidAPS, LoopFollow) sends as `secret`; sent as `token` a single site
// refuses it too (REALTIME-ORIGIN, 2026-12-17), so only `secret` is a row. The client name `native-secret` marks these rows.
const rawSecret = t => ({ secret: t.row.dataToken });

async function restRead(route, t, h) {
  const a = auth(t); const res = await request(route, t, 'GET', '/api/v1/entries.json?count=1&' + a.query, { ...h, ...a.header });
  return { status: res.status, ok: res.status === 200, code: res.status === 200 ? undefined : code(res) };
}
async function restWrite(route, t, h, mills) {
  const a = auth(t); const now = mills || Date.now();
  const res = await request(route, t, 'POST', '/api/v1/entries?' + a.query, { ...h, ...a.header },
    [{ type: 'sgv', sgv: 100 + (now / 1000 % 50 | 0), date: now, dateString: new Date(now).toISOString(), direction: 'Flat', device: 'two-hop-lab' }]);
  return { status: res.status, ok: res.status === 200 || res.status === 201, code: res.status < 300 ? undefined : code(res), mills: now };
}

// Engine.IO v4 polling payloads are joined by \x1e; a Socket.IO packet rides in an Engine.IO message (4).
const enginePackets = text => text.split('\x1e').filter(Boolean);
const liveCheck = (frame, mills) => Array.isArray(frame?.sgvs) && frame.sgvs.some(row => row.mills === mills);

// One Socket.IO session on one transport: open, connect '/', authorize, first dataUpdate and, when asked, the live
// update carrying the entry `write()` stores.
async function socketSession(route, t, h, transport, write, credentialOf = credential) {
  const r = { transport, handshake: null, connect: null, authorize: null, firstUpdate: false, live: null };
  const base = '/socket.io/?EIO=4&transport=';
  const events = []; let ackResolve, wake = () => {};
  // Socket.IO packets (Engine.IO prefix 4 removed): 0 connect, 1 disconnect, 2 event, 3 ack, 4 connect error.
  const onPacket = p => {
    if (p.startsWith('0')) { r.connect = { ok: true }; wake(); return; }
    if (p.startsWith('4')) { let m; try { m = JSON.parse(p.slice(1)).message; } catch { } r.connect = { ok: false, code: 'CONNECT_ERROR:' + (m || '?') }; wake(); return; }
    if (p.startsWith('1')) { r.disconnected = true; ackResolve?.('NAMESPACE_DISCONNECT'); wake(); return; }
    if (p.startsWith('30')) { let a; try { a = JSON.parse(p.slice(2))[0]; } catch { } ackResolve?.(a); return; }
    if (p.startsWith('2')) { try { const [name, value] = JSON.parse(p.slice(1)); events.push({ name, value }); } catch { } wake(); }
  };
  const until = (pred, ms) => new Promise(resolve => {
    const t0 = Date.now();
    const timer = setInterval(() => check(), 100);
    const check = () => { if (pred()) { clearInterval(timer); resolve(true); } else if (Date.now() - t0 > ms) { clearInterval(timer); resolve(false); } };
    wake = check; check();
  });
  const authorize = async send => {
    const ack = new Promise(resolve => { ackResolve = resolve; setTimeout(() => resolve(undefined), STEP_MS); });
    await send('420' + JSON.stringify(['authorize', { client: 'web', ...credentialOf(t), history: 1 }]));
    return describeAck(await ack);
  };
  let close = () => {};
  if (transport === 'polling') {
    const open = await request(route, t, 'GET', base + 'polling&t=a', h);
    if (open.status !== 200 || !open.body.startsWith('0')) { r.handshake = { ok: false, status: open.status, code: code(open) }; return r; }
    const sid = JSON.parse(open.body.slice(1)).sid; r.handshake = { ok: true, status: 200 };
    const q = base + 'polling&sid=' + encodeURIComponent(sid);
    let closed = false;
    const send = p => request(route, t, 'POST', q, h, p);
    close = () => { closed = true; send('1'); };
    (async () => {
      while (!closed) {
        const res = await request(route, t, 'GET', q + '&t=' + Date.now(), h);
        if (res.status !== 200) { r.pollStop = res.status || res.error; wake(); break; }
        for (const p of enginePackets(res.body)) { if (p === '2') send('3'); else if (p.startsWith('4')) onPacket(p.slice(1)); else if (p === '1') { r.engineClosed = true; closed = true; } }
      }
    })();
    const sent = await send('40');
    if (sent.status !== 200) { r.connect = { ok: false, status: sent.status, code: code(sent) }; close(); return r; }
    await until(() => r.connect || r.pollStop, STEP_MS);
    if (!r.connect) r.connect = { ok: false, code: r.pollStop ? 'POLL_' + r.pollStop : 'NO_CONNECT_PACKET' };
    if (r.connect.ok) r.authorize = await authorize(send);
  } else {
    const url = (route.secure ? 'wss://' : 'ws://') + route.host + ':' + route.port + base + 'websocket';
    const ws = new WebSocket(url, { headers: { host: hostFor(route, t), ...spoofFor(route, t), ...h }, servername: route.secure ? t.public : undefined, ca, handshakeTimeout: STEP_MS });
    close = () => { try { ws.close(); } catch { } };
    const opened = await new Promise(resolve => {
      ws.on('unexpected-response', (req, res) => { let b = ''; res.on('data', c => { b += c; }); res.on('end', () => resolve({ ok: false, status: res.statusCode, code: code({ body: b }) })); });
      ws.on('error', e => resolve({ ok: false, status: 0, code: e.code || e.message }));
      ws.on('message', data => {
        const p = String(data);
        if (p.startsWith('0')) return resolve({ ok: true, status: 101 });
        if (p === '2') ws.send('3'); else if (p.startsWith('4')) onPacket(p.slice(1));
      });
      ws.on('close', () => { r.wsClosed = true; wake(); });
    });
    r.handshake = opened;
    if (!opened.ok) return r;
    ws.send('40');
    await until(() => r.connect || r.wsClosed, STEP_MS);
    if (!r.connect) r.connect = { ok: false, code: r.wsClosed ? 'TRANSPORT_CLOSED' : 'NO_CONNECT_PACKET' };
    if (r.connect.ok) r.authorize = await authorize(async p => ws.send(p));
  }
  if (r.authorize?.ok) {
    r.firstUpdate = await until(() => events.some(e => e.name === 'dataUpdate'), STEP_MS * 3);
    if (write) {
      const w = await write();
      r.live = { write: w.status, ok: w.ok && await until(() => events.some(e => e.name === 'dataUpdate' && liveCheck(e.value, w.mills)), LIVE_MS) };
    }
  }
  r.events = [...new Set(events.map(e => e.name))];
  close();
  return r;
}
function describeAck(a) {
  if (a === undefined) return { ok: false, code: 'NO_ACK' };
  if (a && typeof a === 'object') return { ok: a.read === true, read: a.read, write: a.write, keys: Object.keys(a).sort() };
  return { ok: false, code: String(a).slice(0, 60) };
}

// The live write goes to the binding edge directly with a native client's headers, so the live update measures
// delivery over the route under test, not the write route.
const directWrite = t => () => restWrite(ROUTES.direct, t, {}, Date.now());

// Expectations. `ruling` is the end state of the 2026-12-17 ruling: multitenant realtime applies single-site
// lib/server/socket-origin.js with the deployment's TRUST_PROXY peers (from a trusted peer, X-Forwarded-Host and
// X-Forwarded-Proto give the public origin the browser Origin must match; Sec-Fetch-Site: same-origin is accepted;
// same-site and cross-site are refused; no Origin is a native client unless Sec-Fetch-Site names another site), and
// the binding's edge passes the last hop's forwarded headers through. Forwarded headers never select the tenant: a
// route whose Host does not resolve is refused first. `pile` is the check before that fix (the Origin against the
// socket's own scheme and Host).
// Since core 5dc07f3e6 the pile applies the ruling in every role (Host selects; X-Forwarded-Host from a TRUST_PROXY peer
// never selects and is refused only when it names another tenant), so the forwarded routes are served as their Host says
// and the `pile` column no longer differs from `ruling`; both columns stay in the verdict so a core that drifts shows.
// The red control (roles TRUST_PROXY=false, two-hop.sh TWO_HOP_ROLE_TRUST=none) makes the edge's forwarded headers come
// from an untrusted peer: every forwarded row is refused, and the verdict is RED.
// The spoof control (`direct-fwd`) expects what `direct` gets under both: the edge clears an untrusted peer's headers.
function expected(routeName, t, client, kind, EXPECT) {
  const route = ROUTES[routeName];
  const resolves = routeName.startsWith('direct') || (routeName.startsWith('rewrite') ? t.internalRegistered : t.publicRegistered);
  if (!resolves) return 'refused';
  const live = kind === 'polling' || kind === 'websocket';
  if (!live) return ['native', 'browser-sfs', 'browser-plain'].includes(client) ? 'ok' : 'any'; // token REST from another page: recorded, not judged
  if (client === 'native' || client === 'native-secret') return 'ok';
  if (EXPECT === 'pile') {
    if (client === 'browser-sfs' || client === 'browser-plain') return routeName.startsWith('direct') ? 'ok' : 'refused';
    return client === 'cross-no-origin' ? 'ok' : 'refused';
  }
  if (client === 'browser-sfs') return 'ok';
  if (client === 'browser-plain') return routeName.startsWith('direct') || route.forwarded ? 'ok' : 'refused';
  return 'refused';
}

(async () => {
  const rows = [];
  for (const [routeName, route] of Object.entries(ROUTES)) for (const t of TENANTS) for (const [client, headers] of Object.entries(CLIENTS)) {
    const h = headers(route, t);
    const read = await restRead(route, t, h);
    const write = await restWrite(route, t, h);
    rows.push({ route: routeName, tenant: t.label, client, kind: 'rest-read', ok: read.ok, status: read.status, code: read.code });
    rows.push({ route: routeName, tenant: t.label, client, kind: 'rest-write', ok: write.ok, status: write.status, code: write.code });
    for (const transport of ['polling', 'websocket']) {
      const liveWanted = ['native', 'browser-sfs', 'browser-plain'].includes(client);
      const s = await socketSession(route, t, h, transport, liveWanted ? directWrite(t) : undefined);
      const ok = !!(s.handshake?.ok && s.connect?.ok && s.authorize?.ok);
      rows.push({ route: routeName, tenant: t.label, client, kind: transport, ok, handshake: s.handshake, connect: s.connect, authorize: s.authorize,
        firstUpdate: s.firstUpdate, live: s.live, events: s.events, pollStop: s.pollStop });
    }
  }
  // Raw access token as `secret` on a native client's socket, every route (no live write: the authorize and first update).
  for (const [routeName, route] of Object.entries(ROUTES)) for (const t of TENANTS) for (const transport of ['polling', 'websocket']) {
    if (!t.row.dataToken) continue;
    const s = await socketSession(route, t, CLIENTS.native(route, t), transport, undefined, rawSecret);
    rows.push({ route: routeName, tenant: t.label, client: 'native-secret', kind: transport, ok: !!(s.handshake?.ok && s.connect?.ok && s.authorize?.ok),
      handshake: s.handshake, connect: s.connect, authorize: s.authorize, firstUpdate: s.firstUpdate, events: s.events, pollStop: s.pollStop });
  }
  for (const row of rows) {
    const t = TENANTS.find(x => x.label === row.tenant);
    const judge = e => e === 'any' || ((e === 'ok') === row.ok && !(row.ok && e === 'ok' && row.live && !row.live.ok)); // authorized with no live update fails
    row.expectedPile = expected(row.route, t, row.client, row.kind, 'pile'); row.matchPile = judge(row.expectedPile);
    row.expectedRuling = expected(row.route, t, row.client, row.kind, 'ruling'); row.matchRuling = judge(row.expectedRuling);
    row.expected = EXPECT === 'pile' ? row.expectedPile : row.expectedRuling; row.match = EXPECT === 'pile' ? row.matchPile : row.matchRuling;
  }
  const summary = { expect: EXPECT, rows: rows.length, matched: rows.filter(r => r.match).length, mismatched: rows.filter(r => !r.match).length,
    pileMismatched: rows.filter(r => !r.matchPile).length, rulingMismatched: rows.filter(r => !r.matchRuling).length };
  fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify({ edgeTrust: EDGE_TRUST, routes: ROUTES, tenants: TENANTS.map(({ row, ...t }) => t), summary, rows }, null, 2));
  const cell = r => {
    if (r.kind.startsWith('rest')) return (r.ok ? 'ok ' : 'NO ') + r.status + (r.code ? ' ' + r.code : '');
    if (!r.handshake?.ok) return 'NO handshake ' + r.handshake?.status + (r.handshake?.code ? ' ' + r.handshake.code : '');
    if (!r.connect?.ok) return 'NO connect ' + (r.connect?.code || r.connect?.status);
    if (!r.authorize?.ok) return 'NO authorize ' + (r.authorize?.code || JSON.stringify(r.authorize));
    return 'ok' + (r.firstUpdate ? ' +update' : ' no-update') + (r.live ? (r.live.ok ? ' +live' : ' NO-live') : '');
  };
  const lines = ['two-hop edge lab verdict, expectation: ' + EXPECT + ', edge trust: ' + EDGE_TRUST, ''];
  lines.push(['route', 'tenant', 'client', 'kind', 'measured', 'pile expects', 'match', 'ruling expects', 'match'].join(' | '));
  for (const r of rows) lines.push([r.route, r.tenant, r.client, r.kind, cell(r), r.expectedPile, r.matchPile ? 'yes' : 'NO', r.expectedRuling, r.matchRuling ? 'yes' : 'NO'].join(' | '));
  lines.push('', `rows ${summary.rows}; against the pile's check: ${summary.pileMismatched} mismatched; against the ruling: ${summary.rulingMismatched} mismatched`,
    `verdict (expectation ${EXPECT}): ${summary.mismatched ? 'RED' : 'GREEN'}`);
  fs.writeFileSync(path.join(out, 'verdict.txt'), lines.join('\n') + '\n');
  process.stdout.write(lines.join('\n') + '\n');
  process.exit(summary.mismatched ? 1 : 0);
})().catch(e => { console.error('probe failed', e && e.stack); process.exit(2); });
