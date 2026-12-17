'use strict';

// Synthetic reference defaults, independent of an application's socket count.
// The operator can size these per-client-IP budgets for the measured topology.
// Existing Engine.IO sessions do not consume the new-handshake rate budget.
const DEFAULTS = Object.freeze({ connections: 50000, rate: 5000, burst: 10000, workerConnections: 16384, workerProcesses: 'auto' });
function policy(source = process.env) {
  const names = { connections: 'NS_EDGE_CONNECTIONS_PER_IP', rate: 'NS_EDGE_HANDSHAKES_PER_SECOND', burst: 'NS_EDGE_HANDSHAKE_BURST', workerConnections: 'NS_EDGE_WORKER_CONNECTIONS' };
  const workers = source.NS_EDGE_WORKER_PROCESSES === undefined ? DEFAULTS.workerProcesses : source.NS_EDGE_WORKER_PROCESSES;
  if (typeof workers !== 'string' || (workers !== 'auto' && (!/^[1-9][0-9]?$/.test(workers) || Number(workers) > 64))) throw new TypeError('NS_EDGE_WORKER_PROCESSES must be auto or 1..64');
  return { workerProcesses: workers === 'auto' ? workers : Number(workers), ...Object.fromEntries(Object.entries(names).map(([kind, name]) => {
    const raw = source[name] === undefined ? String(DEFAULTS[kind]) : source[name];
    const minimum = kind === 'workerConnections' ? 128 : 1, maximum = kind === 'workerConnections' ? 32768 : 1000000;
    if (typeof raw !== 'string' || !/^[1-9][0-9]{0,6}$/.test(raw) || Number(raw) < minimum || Number(raw) > maximum) throw new TypeError(name + ' must be ' + minimum + '..' + maximum);
    return [kind, Number(raw)];
  })) };
}
// The edge's own trusted peers (decision deployment-ingress-peer-list-trust): a comma list of IP
// addresses or CIDRs whose X-Forwarded-Host/-Proto the edge passes to api and realtime (nginx.conf,
// `geo $edge_trusted_peer`). Unset or empty trusts no peer and the edge clears them, as before.
const net = require('node:net');
const GEO = 'geo $edge_trusted_peer { default 0; }';
function trustedPeers(source = process.env) {
  const raw = source.NS_EDGE_TRUSTED_PEERS === undefined ? '' : source.NS_EDGE_TRUSTED_PEERS;
  if (typeof raw !== 'string') throw new TypeError('NS_EDGE_TRUSTED_PEERS must be a comma list of IP addresses or CIDRs');
  if (!raw.trim()) return [];
  return raw.split(',').map(entry => {
    const value = entry.trim(), [address, prefix, extra] = value.split('/'), family = net.isIP(address);
    if (!family || extra !== undefined || (prefix !== undefined && (!/^(?:0|[1-9][0-9]{0,2})$/.test(prefix) || Number(prefix) > (family === 4 ? 32 : 128)))) {
      throw new TypeError('NS_EDGE_TRUSTED_PEERS must be a comma list of IP addresses or CIDRs');
    }
    return value;
  });
}
function render(template, { replicas = 1, realtime = false, source = process.env } = {}) {
  const selected = policy(source), peers = trustedPeers(source);
  if (template.split(GEO).length !== 2) throw new TypeError('Unexpected Compose edge template');
  const marker = '  upstream api { zone upstream_api 64k; server api:1337 resolve; }';
  const location = '    location ^~ /socket.io/ {';
  if (template.split('worker_processes auto;').length !== 2 || !template.includes(marker) || !template.includes(location) || !template.includes('events { worker_connections 1024; }')) throw new TypeError('Unexpected Compose edge template');
  const rules = [
    '  map $arg_sid $handshake_client { "" $binary_remote_addr; default ""; }',
    '  limit_conn_zone $binary_remote_addr zone=socket_connections:10m;',
    '  limit_req_zone $handshake_client zone=socket_handshakes:10m rate=' + selected.rate + 'r/s;',
    '  limit_conn_status 429;',
    '  limit_req_status 429;'
  ].join('\n');
  return template.replace('worker_processes auto;', 'worker_processes ' + selected.workerProcesses + ';').replace('events { worker_connections 1024; }', 'worker_rlimit_nofile 65536;\nevents { worker_connections ' + selected.workerConnections + '; }').replace(marker, rules + '\n' + (replicas > 1 ? marker.replace('server api:', 'server api-internal:') : marker))
    .replace('server realtime:1339 resolve;', realtime ? 'server socket-edge:1343 resolve;' : 'server realtime:1339 resolve;')
    .replace(location, location + '\n      limit_conn socket_connections ' + selected.connections + ';\n      limit_req zone=socket_handshakes burst=' + selected.burst + ' nodelay;')
    .replace(GEO, 'geo $edge_trusted_peer { default 0;' + peers.map(peer => ' ' + peer + ' 1;').join('') + ' }');
}
module.exports = { DEFAULTS, policy, trustedPeers, render };
