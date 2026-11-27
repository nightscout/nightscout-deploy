'use strict';

// Reference route edge for the legacy move (contract: GET /v1/migration/routes on the controller's
// internal listener). Applies whole generations per hostname, answers lookups from memory, closes
// open connections to a hostname's old upstream when that hostname flips, and keeps serving the
// last applied generation when the controller is unreachable. Zero dependencies; a provider edge
// implements the same contract privately.
//
// Host handling: the public Host is passed through unchanged to both sides. Caller-supplied
// forwarding and selector headers are dropped; X-Forwarded-For is set to the socket peer. The
// multitenant side trusts this edge by peer list (decision deployment-ingress-peer-list-trust),
// so it must be started with this edge's address in TRUST_PROXY.
const http = require('node:http');
const https = require('node:https');

const DROPPED = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-original-host', 'x-internal-name'];

function hostKey(value) {
  if (typeof value !== 'string') return null;
  const host = value.trim().toLowerCase().replace(/:\d+$/, '');
  return host === '' ? null : host;
}

// A generation is accepted whole or not at all.
function parseRoutes(body) {
  if (!body || !Number.isSafeInteger(body.generation) || !Array.isArray(body.routes)) throw new TypeError('routes: generation and routes[] required');
  const routes = new Map();
  for (const r of body.routes) {
    const host = hostKey(r && r.hostname);
    if (!host || routes.has(host)) throw new TypeError('routes: hostname missing or duplicated');
    if (r.active !== 'legacy' && r.active !== 'multitenant') throw new TypeError('routes: active must be legacy or multitenant for ' + host);
    let legacy = null;
    if (r.active === 'legacy') {
      let url;
      try { url = new URL(r.legacy_upstream); } catch { throw new TypeError('routes: legacy_upstream must be a URL for ' + host); }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new TypeError('routes: legacy_upstream must be http(s) for ' + host);
      legacy = url.origin;
    }
    routes.set(host, { active: r.active, legacy });
  }
  return { generation: body.generation, routes };
}

// A hostname's connections close only when its own target changed.
const sameTarget = (a, b) => !!a && !!b && a.active === b.active && a.legacy === b.legacy;

function create({ controllerUrl, multitenantUpstream, pollMs = 2000, pollTimeoutMs = 3000, token, changed, log = () => {} }) {
  if (!controllerUrl || !multitenantUpstream) throw new TypeError('controllerUrl and multitenantUpstream required');
  const mt = new URL(multitenantUpstream).origin;
  const differs = changed || ((before, after) => !sameTarget(before, after));
  let applied = { generation: -1, routes: new Map() };
  let timer = null, stopped = false;
  const status = { polls: 0, failures: 0, lastError: null };
  const open = new Map(); // host -> Set of { destroy }

  const track = (host, closer) => { let s = open.get(host); if (!s) open.set(host, s = new Set()); s.add(closer); return () => { s.delete(closer); if (!s.size) open.delete(host); }; };
  const closeHost = host => { const s = open.get(host); if (s) for (const c of [...s]) c(); };

  function apply(next) {
    if (next.generation <= applied.generation) return false;
    const before = applied.routes;
    const hosts = new Set([...before.keys(), ...next.routes.keys()]);
    applied = next; // one assignment: lookups see the old generation or the new one, never a mix
    for (const host of hosts) if (differs(before.get(host), next.routes.get(host))) closeHost(host);
    log({ event: 'applied', generation: next.generation, routes: next.routes.size });
    return true;
  }

  async function poll() {
    status.polls++;
    try {
      const res = await fetch(controllerUrl, { headers: token ? { authorization: 'Bearer ' + token } : {}, signal: AbortSignal.timeout(pollTimeoutMs) });
      if (!res.ok) throw new Error('controller answered ' + res.status);
      const changedNow = apply(parseRoutes(await res.json()));
      status.lastError = null;
      return changedNow;
    } catch (e) { // unreachable or malformed: keep the last applied generation
      status.failures++; status.lastError = e.message;
      log({ event: 'poll-failed', error: e.message, generation: applied.generation });
      return false;
    }
  }

  function target(host) {
    const route = applied.routes.get(host);
    if (!route) return null;
    return route.active === 'multitenant' ? mt : route.legacy;
  }

  function headersFor(req) {
    const headers = { ...req.headers };
    for (const name of DROPPED) delete headers[name];
    headers['x-forwarded-for'] = req.socket.remoteAddress || '';
    return headers; // Host stays the public host
  }

  function refuse(res, status_) {
    if (res.writeHead) { if (!res.headersSent) res.writeHead(status_); res.end(); }
    else res.end('HTTP/1.1 ' + status_ + ' Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  }

  function forward(req, out, head) {
    const host = hostKey(req.headers.host);
    const origin = host && target(host);
    if (!origin) return refuse(out, 404);
    const dest = new URL(origin);
    const transport = dest.protocol === 'https:' ? https : http;
    const upstream = transport.request(dest, { method: req.method, path: req.url, headers: headersFor(req), agent: false });
    const sockets = () => { upstream.destroy(); out.destroy(); };
    const untrack = track(host, sockets);
    upstream.once('close', untrack);
    out.once('close', () => { untrack(); upstream.destroy(); });
    upstream.once('error', () => { untrack(); if (out.headersSent === true) out.destroy(); else refuse(out, 502); });
    upstream.once('response', response => {
      if (head !== undefined) { response.destroy(); return refuse(out, 502); }
      out.writeHead(response.statusCode, response.headers);
      response.once('error', () => out.destroy());
      response.pipe(out);
    });
    upstream.once('upgrade', (response, socket, upstreamHead) => {
      if (head === undefined) { socket.destroy(); return; }
      const closer = () => { socket.destroy(); out.destroy(); };
      const untrackSocket = track(host, closer);
      socket.once('close', () => { untrackSocket(); out.destroy(); });
      out.once('close', () => { untrackSocket(); socket.destroy(); });
      socket.once('error', () => out.destroy());
      out.once('error', () => socket.destroy());
      let raw = 'HTTP/1.1 ' + response.statusCode + ' ' + response.statusMessage + '\r\n';
      for (let i = 0; i < response.rawHeaders.length; i += 2) raw += response.rawHeaders[i] + ': ' + response.rawHeaders[i + 1] + '\r\n';
      out.write(raw + '\r\n'); if (upstreamHead.length) out.write(upstreamHead);
      socket.pipe(out); out.pipe(socket);
    });
    if (head !== undefined) { if (head.length) upstream.write(head); upstream.end(); } else req.pipe(upstream);
  }

  const server = http.createServer((req, res) => forward(req, res));
  server.on('upgrade', (req, socket, head) => forward(req, socket, head));

  return {
    server, poll, status, lookup: host => target(hostKey(host)),
    generation: () => applied.generation,
    openCount: host => (open.get(host) || new Set()).size,
    async start(port = 0, address = '0.0.0.0') {
      await poll();
      const tick = async () => { if (stopped) return; await poll(); timer = setTimeout(tick, pollMs); timer.unref?.(); };
      timer = setTimeout(tick, pollMs); timer.unref?.();
      await new Promise(resolve => server.listen(port, address, resolve));
      return server.address().port;
    },
    async stop() {
      stopped = true; clearTimeout(timer);
      for (const host of [...open.keys()]) closeHost(host);
      await new Promise(resolve => server.close(resolve)); server.closeAllConnections?.();
    }
  };
}

module.exports = { create, parseRoutes, hostKey };
