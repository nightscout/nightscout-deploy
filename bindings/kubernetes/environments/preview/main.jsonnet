// Preview environment: per-role workloads at K=1, synthetic tenants only.
// Exact artifact inputs come from the chosen coherent core/deploy image pair.
local nightscout = import 'ns/nightscout.libsonnet';

nightscout.new({
  namespace: 'nightscout-preview',
  sourceCommit: std.extVar('NS_SOURCE_COMMIT'),
  // The roles' TRUST_PROXY: the cluster's Pod CIDR (the edge and socket-edge Pods connect to the roles).
  edge: { rolePeers: ['10.244.0.0/16'] },
  images: {
    // Explicit artifact input. The historical stock image cannot run maintained CDC.
    postgres: std.extVar('NS_PGSTREAM_POSTGRES_IMAGE'),
    // Supply the already-qualified stock core image; rendering does not build it.
    app: std.extVar('NS_APP_IMAGE'),
    // The deployment tooling image built FROM that image (Compose tree's Dockerfile).
    tooling: std.extVar('NS_DEMO_IMAGE'),
  },
})
