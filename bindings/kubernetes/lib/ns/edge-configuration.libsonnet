// Source-bound nginx numeric projection. The Unix nginx process table has
// 1024 child slots shared by workers/helpers/reload generations; available slots
// and effective OS descriptors remain environment observations, not capacity.
local fields = ['workerProcesses', 'workerConnections'];
{
  selected(c)::
    assert std.type(c) == 'object' : 'EDGE_CONFIGURATION';
    assert std.length([k for k in std.objectFields(c) if !std.member(['serviceType', 'port', 'trustedPeers', 'rolePeers'] + fields, k)]) == 0 : 'EDGE_CONFIGURATION_FIELDS';
    assert !std.objectHas(c, 'workerProcesses') || (std.type(c.workerProcesses) == 'number' && std.floor(c.workerProcesses) == c.workerProcesses && c.workerProcesses >= 1 && c.workerProcesses <= 1024) : 'EDGE_WORKER_PROCESSES';
    assert !std.objectHas(c, 'workerConnections') || (std.type(c.workerConnections) == 'number' && std.floor(c.workerConnections) == c.workerConnections && c.workerConnections >= 1 && c.workerConnections <= 9007199254740991) : 'EDGE_WORKER_CONNECTIONS';
    std.length([k for k in fields if std.objectHas(c, k)]) > 0,
  requested(c):: if !self.selected(c) then null else { [k]: c[k] for k in fields if std.objectHas(c, k) },
  record(c)::
    local r = self.requested(c);
    if r == null then null else {
      requested: r,
      effective: {
        workerProcesses: if std.objectHas(r, 'workerProcesses') then r.workerProcesses else 'auto',
        workerConnections: if std.objectHas(r, 'workerConnections') then r.workerConnections else 1024,
      },
      sourceAsset: 'assets/nginx.conf',
      descriptorLimit: 'INHERITED_OS_UNMEASURED',
    },
  // The edge's own trusted peers (decision deployment-ingress-peer-list-trust): IP addresses or CIDRs
  // whose X-Forwarded-Host/-Proto pass to api and realtime (assets/nginx.conf `geo $edge_trusted_peer`).
  // Absent or empty trusts no peer and the edge clears them. Same rule as Compose edge.js trustedPeers.
  local addressList(list, code) =
    local v4 = '^((25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])[.]){3}(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])(/(3[0-2]|[12]?[0-9]))?$';
    local v6 = '^[0-9a-fA-F:]*:[0-9a-fA-F:.]*(/(12[0-8]|1[01][0-9]|[1-9]?[0-9]))?$';
    assert std.type(list) == 'array' && std.length([p for p in list if !(std.type(p) == 'string' && (std.native('regexMatch')(v4, p) || std.native('regexMatch')(v6, p)))]) == 0 : code;
    list,
  peers(c)::
    addressList(if std.objectHas(c, 'trustedPeers') then c.trustedPeers else [], 'EDGE_TRUSTED_PEERS'),
  // The roles' own peer list, TRUST_PROXY on api, realtime, tenant-admin, ui and the socket-edge (decision
  // deployment-ingress-peer-list-trust; core refuses to start a multitenant role without it): what connects to a role,
  // the edge nginx and socket-edge Pods, so the Pod CIDR of the cluster (or the pinned addresses). No default: it is the
  // operator's input, a separate set from `trustedPeers` (the peers in front of the edge).
  rolePeers(c)::
    assert std.objectHas(c, 'rolePeers') : 'EDGE_ROLE_PEERS_REQUIRED';
    local list = addressList(c.rolePeers, 'EDGE_ROLE_PEERS');
    assert std.length(list) > 0 : 'EDGE_ROLE_PEERS_REQUIRED';
    list,
  trustProxy(c):: std.join(',', self.rolePeers(c)),
  geo:: 'geo $edge_trusted_peer { default 0; }',
  render(source, c)::
    local peers = self.peers(c);
    assert std.length(std.findSubstr(self.geo, source)) == 1 : 'EDGE_SOURCE_SHAPE';
    local trusted = if std.length(peers) == 0 then source else std.strReplace(source, self.geo, 'geo $edge_trusted_peer { default 0;' + std.join('', [' ' + p + ' 1;' for p in peers]) + ' }');
    self.renderWorkers(trusted, c),
  renderWorkers(source, c)::
    local r = self.requested(c);
    if r == null then source else
      assert std.length(std.findSubstr('worker_processes', source)) == 1 && std.length(std.findSubstr('worker_connections', source)) == 1 && std.length(std.findSubstr('worker_processes auto;', source)) == 1 && std.length(std.findSubstr('worker_connections 1024;', source)) == 1 : 'EDGE_SOURCE_SHAPE';
      local workers = if std.objectHas(r, 'workerProcesses') then std.strReplace(source, 'worker_processes auto;', 'worker_processes ' + std.toString(r.workerProcesses) + ';') else source;
      if std.objectHas(r, 'workerConnections') then std.strReplace(workers, 'worker_connections 1024;', 'worker_connections ' + std.toString(r.workerConnections) + ';') else workers,
}
