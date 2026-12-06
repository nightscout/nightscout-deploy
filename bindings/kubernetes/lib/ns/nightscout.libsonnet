// Kubernetes binding of the multitenant Compose tree (../../compose/multitenant).
//
// Same image, same commands, same scoped credentials, same in-container paths. What
// changes is only the binding: Compose services become ordinary Kubernetes resources.
//
//   api (Deployment)               apiReplicas (two or more), RollingUpdate, a PodDisruptionBudget;
//                                  each api Pod carries the Vault Agent as a native sidecar
//   tenant-admin (Deployment)      one replica, Recreate
//   evaluator, realtime (StatefulSets) slice = Pod ordinal, K from `slices`
//                                  (components.libsonnet); evaluator K>1 uses the Compose roster
//   admin (Deployment)             the ownership-operations plane on its own Pod address and port;
//                                  ClusterIP only, NetworkPolicy admits operator Pods only
//   ui, edge (Deployments)         the shipped pages and the reference nginx (consumer entry)
//   postgres, vault (StatefulSets) the backing stores, same image digests as Compose
//   provision (Job)                PostgreSQL roles and schemas, Vault tokens, Vault Kubernetes auth
//   primer (Job)                   optional synthetic tenant provisioning through admin
//
// No credential is rendered. Secrets flow in, never out (decision provisioning-secrets-in):
// scripts/secrets.sh seeds every credential and renders every role document before apply, the
// provision Job only reads its mounted credentials, and one apply converges. This file only names
// the Secrets.
{
  // The Secret holding Vault's unseal key (the vault sidecar mounts it; the provision step vault-unseal-custody writes it).
  unsealSecretName:: 'ns-vault-unseal',
  custodyName:: 'vault-unseal-custody',
  defaults:: {
    namespace: 'nightscout-preview',
    // Deployment prefix of the plan (config.js layout()); PostgreSQL identities are <prefix>_<name>.
    prefix: 'nsdemo',
    // Core commit the image is built from (the Compose tree's SOURCE.md).
    sourceCommit: null,  // required: 40 hex
    images: {
      // The Compose image, built by the Compose tree's build.js and re-tagged by the source
      // commit before it is loaded into the cluster: an exact tag, never :local or :latest.
      app: null,  // required
      // Same digests as ../../compose/multitenant/compose.yaml.
      postgres: null,  // required: supplied maintained PostgreSQL image digest
      vault: 'hashicorp/vault@sha256:962a92876e168d68eaaa24b0b8b49bbce1cb63024060a67bba95cd158a366fc2',
      nginx: 'nginx@sha256:65645c7bb6a0661892a8b03b89d0743208a18dd2f3f17a54ef4b76fb8e2f2a10',
    },
    // Decision statefulset-ordinal-scaling: K per sliced role. The same value sets the
    // StatefulSet replicas and the slice count. Evaluator K>1: hostname ordinal, NS_EVALUATOR_SLICES,
    // private addresses evaluator-<i>.evaluator (components.libsonnet).
    apiReplicas: 2,
    // null: max_connections is the rendered connection budget (connection-budget.libsonnet),
    // never below 140. A number must hold the budget, else the render refuses.
    postgresMaxConnections: null,
    // Pool max per role (NS_POOL_<ROLE>_MAX), rendered into each role and counted in the budget.
    pools: {},
    // Evaluator memory request base + per resident x residentMax (busiest-slice bound); refit inputs.
    evaluatorMemory: {},
    // Writer-driven is the only input transport; the field is kept for existing binding inputs.
    inputTransport: 'writer-driven',
    slices: { realtime: 1, evaluator: 1 },
    // Above the serve.internal drain deadline (NS_SERVE_INTERNAL_SHUTDOWN_TIMEOUT_MS, default
    // 5000 ms, at most 8000 ms since core round-5 RS; decision internal-listener-graceful-shutdown).
    // For api it must also hold the preStop sleep plus core's 10 s shutdown bound
    // (components.libsonnet asserts it).
    terminationGraceSeconds: 30,
    vaultAgent: {
      serviceAccount: 'ns-cohort',
      audience: 'vault',
      tokenTtl: '1h',
      tokenMaxTtl: '24h',
    },
    edge: {
      // ClusterIP plus `kubectl port-forward` is the Compose 127.0.0.1:18080 publication. A
      // LoadBalancer is the operator's choice for a real address.
      serviceType: 'ClusterIP',
      port: 8080,
    },
    imageDeployCommit: null,  // supplied with the selected application image
    bindingIdentity: 'UNSET',
    runId: 'synthetic-preview',
    profile: 'standard',
    resourceAccounting: 'requests-v1',
    tenantCount: 2,
    // Provision Job deadline. With migration.largestRelationBytes declared and no authored value here,
    // the deadline is the larger of this default and the migration budget (below).
    provisionDeadlineSeconds: 900,
    // Catalogue migration budget for a restored database. largestRelationBytes: heap bytes of the
    // largest relation a migration statement may scan or index (null: nothing is derived and the
    // render is unchanged). Then, unless migrationIndexBuildTimeoutMs is authored,
    //   index build timeout = max(60 s, ceil(largestRelationBytes / buildBytesPerSecond x safetyFactor))
    // and the provision Job needs the larger timeout x longStatements + otherStepsSeconds.
    // buildBytesPerSecond is the one measured rate (2026-11-24, 10k-tenant restore: a partial index
    // over a 13,110,624,256-byte heap in 59.613 s, 219.9 MB/s, on that run's PostgreSQL node); refit it
    // for other storage. safetyFactor, longStatements and otherStepsSeconds are declared, not measured.
    migration: {
      largestRelationBytes: null,
      buildBytesPerSecond: 220000000,
      safetyFactor: 3,
      longStatements: 1,
      otherStepsSeconds: 300,
    },
    imagePullSecrets: [],
    placement: {},
    placementByWorkload: {},
    // Extra environment rows per application role (api, evaluator, realtime, tenant-admin),
    // appended after the binding's own rows: diagnostics and profiling switches only.
    roleEnv: {},
    // Lean clinical storage (core increment 2): the explicitly named installation key schema shared by
    // entries and treatments. mandatory (core contract C3(3)); the name is passed to the
    // bootstrap and to the api, evaluator and realtime as NS_STORAGE_KEYS_NAMESPACE.
    storageKeysNamespace: 'nsdemo_storage_keys',
    // PostgreSQL data checksums at initdb (decision fixture-data-checksums, 2026-11-25): storage corruption is then
    // detected by PostgreSQL when it reads a page. null: on for lab and capacity renders (profile
    // 'existing-capacity' or labMetrics enabled), off otherwise, so the standard (production) render is unchanged.
    // true/false is the operator's explicit choice. initdb alone reads it: an existing or restored data directory
    // keeps the setting it was created with.
    postgresDataChecksums: null,
    // PostgreSQL server settings passed as -c name=value (sorted), e.g. shared_buffers for a large
    // tenant count; empty keeps the image defaults.
    postgresSettings: {},
    // One PostgreSQL primary sized vertically (postgres-sizing.json): null keeps the image defaults and
    // the planned requests; '1k', '3k', '5k' or '10k' selects a tier's settings, requests and claim. Explicit
    // postgresSettings, resources.postgres.requests and storage.postgres each override the tier's value.
    postgresSizing: null,
    // PostgreSQL alone on its own node: null schedules postgres like every other workload. Otherwise
    // { nodeSelector: {...}, taint: { key, value } } gives postgres that nodeSelector and a NoSchedule
    // toleration for the operator-made taint key=value:NoSchedule on that node pool. No other workload
    // may tolerate the key (the render refuses), so nothing else is scheduled there; NoSchedule never
    // evicts a running Pod.
    postgresNode: null,
    // Opt-in lab metrics (lab-metrics.libsonnet): per-namespace Prometheus, postgres_exporter
    // sidecar and NS_METRICS=true on the roles. Off by default; off renders nothing extra.
    labMetrics: (import 'lab-metrics.libsonnet').defaults,
    // Opt-in vcpool role (vcpool.libsonnet): the tenant-side Nightscout connector. Off by default; off
    // renders nothing extra.
    vcpool: (import 'vcpool.libsonnet').defaults,
    // socket-edge (realtime K>1 only, components.libsonnet): replicas null = min(realtime K, 16), one per
    // realtime slice up to 16; an integer 1..16 is the operator's stated count. Each replica routes every
    // tenant by the same static map and holds no session state, so no client is pinned to one.
    socketEdge: { replicas: null },
    resources: {
      [name]: {
        requests: { cpu: '25m', memory: '32Mi', 'ephemeral-storage': '16Mi' },
        limits: { cpu: '500m', memory: '256Mi', 'ephemeral-storage': '128Mi' },
      }
      for name in ['install-config', 'vault-agent', 'wait-stores', 'bootstrap', 'vault-kubernetes-auth', 'primer', 'api', 'realtime', 'evaluator', 'tenant-admin', 'admin', 'ui', 'postgres', 'nginx', 'vault', 'prometheus', 'postgres-exporter', 'vcpool', 'connector-entry', 'devicestatus-seal', 'socket-edge', 'unseal', 'vault-unseal-custody']
    },
    storage: { mode: 'dynamic', postgres: '1Gi', vault: '256Mi', provisionState: '64Mi', primerResults: '64Mi', claims: {} },
  },

  // Effective PostgreSQL settings, requests and claim (postgres-sizing.json); explicit postgresSettings win.
  postgresSizing(c)::
    local tiers = (import 'postgres-sizing.json').tiers;
    local forbidden = ['max_connections', 'reserved_connections', 'shared_preload_libraries', 'track_io_timing'];
    assert c.postgresSizing == null || (std.isString(c.postgresSizing) && std.objectHas(tiers, c.postgresSizing)) :
      'postgresSizing must be null or one of ' + std.join(', ', std.objectFields(tiers));
    local tier = if c.postgresSizing == null then null else tiers[c.postgresSizing];
    local settings = (if tier == null then {} else tier.settings) + c.postgresSettings;
    assert std.length([k for k in std.objectFields(settings) if std.member(forbidden, k)]) == 0 :
      'postgresSettings must not set ' + std.join(', ', forbidden) + ' (the binding owns them)';
    { settings: settings, requests: if tier == null then null else tier.requests,
      claim: if tier == null then null else tier.claim, nodeSize: if tier == null then null else tier.nodeSize,
      appNodeSize: if tier == null then null else std.get(tier, 'appNodeSize', null),
      roleRequests: if tier == null then {} else std.get(tier, 'roleRequests', {}) },

  // PostgreSQL on its own node: the node's selector and a NoSchedule toleration for its taint, added to
  // the run's own tolerations (a capacity pool taint, for example). Refuses any other workload that would
  // tolerate the dedicated taint and any per-workload postgres placement that would contradict it.
  postgresPlacement(c)::
    local n = c.postgresNode;
    assert std.isObject(n) && std.objectHas(n, 'nodeSelector') && std.isObject(n.nodeSelector) && std.length(std.objectFields(n.nodeSelector)) > 0 &&
           std.objectHas(n, 'taint') && std.isObject(n.taint) && std.isString(std.get(n.taint, 'key')) && std.length(n.taint.key) > 0 &&
           std.isString(std.get(n.taint, 'value')) && std.length(n.taint.value) > 0 &&
           std.length([k for k in std.objectFields(n) if !std.member(['nodeSelector', 'taint'], k)]) == 0 &&
           std.length([k for k in std.objectFields(n.taint) if !std.member(['key', 'value'], k)]) == 0 :
      'postgresNode must be { nodeSelector: {non-empty}, taint: { key, value } } (the effect is always NoSchedule)';
    assert !std.objectHas(c.placement, 'nodeName') : 'postgresNode cannot be combined with placement.nodeName';
    assert !std.objectHas(c.placementByWorkload, 'postgres') : 'postgresNode and placementByWorkload.postgres both place postgres; choose one';
    local tolerates(t) = std.isObject(t) && (std.get(t, 'key', '') == n.taint.key || (std.get(t, 'operator', 'Equal') == 'Exists' && std.get(t, 'key', '') == ''));
    local shared = std.get(c.placement, 'tolerations', []);
    assert std.length([t for t in shared if tolerates(t)]) == 0 : 'placement.tolerations must not tolerate the postgres node taint ' + n.taint.key;
    local others = [w for w in std.objectFields(c.placementByWorkload)
                    if std.length([t for t in std.get(c.placementByWorkload[w], 'tolerations', []) if tolerates(t)]) > 0];
    assert std.length(others) == 0 : 'only postgres may tolerate the postgres node taint ' + n.taint.key + '; refused for ' + std.join(', ', others);
    { [k]: c.placement[k] for k in std.objectFields(c.placement) if !std.member(['nodeSelector', 'tolerations', 'affinity', 'topologySpreadConstraints'], k) } + {
      nodeSelector: n.nodeSelector,
      tolerations: shared + [{ key: n.taint.key, operator: 'Equal', value: n.taint.value, effect: 'NoSchedule' }],
    },

  // The effective data-checksum choice and where it came from.
  postgresDataChecksums(c)::
    assert c.postgresDataChecksums == null || std.isBoolean(c.postgresDataChecksums) : 'postgresDataChecksums must be null, true or false';
    local lab = c.profile == 'existing-capacity' || (import 'lab-metrics.libsonnet').enabled(c);
    if c.postgresDataChecksums != null then { enabled: c.postgresDataChecksums, basis: 'authored' }
    else { enabled: lab, basis: if lab then 'lab-or-capacity-default' else 'standard-default' },

  // The merged inputs, with evaluator K resolved from the tenant roster (C5(3), C5(6)): when
  // evaluatorTenantsPerSlice (served tenants per evaluator slice) is set and slices.evaluator is not
  // authored, slices.evaluator = ceil(tenantCount / evaluatorTenantsPerSlice). An authored
  // slices.evaluator is the operator override. Neither set: K = 1 (the default). A derived K above core's
  // slice limit (components.libsonnet sliceLimit) refuses the render; raise the target. K changes only by a planned
  // restart (C5(3)): a roster change that moves the derived K is a K change.
  // A postgresSizing tier that carries `slices` (1k, 3k, 5k and 10k, rulings 2026-12-02/03/04, sized for Xeon 8168 on
  // g-8vcpu-32gb application nodes) supplies each role's K when neither an authored slices value nor
  // evaluatorTenantsPerSlice sets it.
  config(overrides)::
    local c = std.mergePatch($.defaults, overrides);
    local target = std.get(c, 'evaluatorTenantsPerSlice', null);
    local authoredSlices = std.get(overrides, 'slices', null);
    local authored = std.isObject(authoredSlices) && std.objectHas(authoredSlices, 'evaluator');
    local authoredRealtime = std.isObject(authoredSlices) && std.objectHas(authoredSlices, 'realtime');
    local tiers = (import 'postgres-sizing.json').tiers;
    local tierSlices = if std.isString(c.postgresSizing) && std.objectHas(tiers, c.postgresSizing) then std.get(tiers[c.postgresSizing], 'slices', {}) else {};
    assert target == null || (std.isNumber(target) && target == std.floor(target) && target >= 1) :
      'evaluatorTenantsPerSlice must be null or a positive integer';
    local derived = if target == null then null else std.max(1, std.ceil(c.tenantCount / target));
    local limit = (import 'components.libsonnet').sliceLimit;
    assert derived == null || authored || derived <= limit :
      'evaluatorTenantsPerSlice ' + target + ' at tenantCount ' + c.tenantCount + ' derives evaluator K ' + derived +
      ", above core's slice limit " + limit + ': the target must be at least ' + std.ceil(c.tenantCount / limit);
    c + { slices+: {
      evaluator: if authored then c.slices.evaluator else if derived != null then derived else std.get(tierSlices, 'evaluator', c.slices.evaluator),
      realtime: if authoredRealtime then c.slices.realtime else std.get(tierSlices, 'realtime', c.slices.realtime),
    } },

  raw(overrides):: {
    local c = $.config(overrides),
    local ns = c.namespace,
    local plan = (import 'connection-budget.libsonnet').plan(c),
    local clinicalReserved = plan.clinicalReserved,
    local superuserReserved = plan.superuserReserved,  // PostgreSQL default, left at its image setting.
    local maxConnections = plan.maxConnections,
    local sizing = $.postgresSizing(c),
    local authoredStorage = std.objectHas(overrides, 'storage') && std.isObject(overrides.storage) && std.objectHas(overrides.storage, 'postgres'),
    local postgresClaim = if sizing.claim != null && !authoredStorage then sizing.claim else c.storage.postgres,
    local m = { largestRelationBytes: null } + c.migration,
    local positive(x) = std.isNumber(x) && x > 0,
    local whole(x) = std.isNumber(x) && x == std.floor(x),
    assert (m.largestRelationBytes == null || (whole(m.largestRelationBytes) && m.largestRelationBytes >= 0)) &&
           positive(m.buildBytesPerSecond) && std.isNumber(m.safetyFactor) && m.safetyFactor >= 1 &&
           whole(m.longStatements) && m.longStatements >= 1 && whole(m.otherStepsSeconds) && m.otherStepsSeconds >= 0 :
           'migration needs largestRelationBytes null or a non-negative integer, a positive buildBytesPerSecond, safetyFactor >= 1, longStatements >= 1 and otherStepsSeconds >= 0',
    local authoredTimeout = std.get(c, 'migrationStatementTimeoutMs', null),
    local derivedTimeout = if m.largestRelationBytes == null then null
                           else 1000 * std.max(60, std.ceil(m.largestRelationBytes / m.buildBytesPerSecond * m.safetyFactor)),
    assert authoredTimeout == null || (whole(authoredTimeout) && authoredTimeout >= 1 && authoredTimeout <= 600000) :
           'migrationStatementTimeoutMs must be an integer from 1 to 600000',
    local indexTimeout = std.get(c, 'migrationIndexBuildTimeoutMs', derivedTimeout),
    assert indexTimeout == null || (whole(indexTimeout) && indexTimeout >= 1 && indexTimeout <= 86400000) :
           'migrationIndexBuildTimeoutMs must be an integer from 1 to 86400000',
    assert derivedTimeout == null || (indexTimeout != null && indexTimeout >= derivedTimeout) :
           'migrationIndexBuildTimeoutMs is below the ' + derivedTimeout + ' ms derived from migration.largestRelationBytes',
    local migrationTimeout = std.max(if indexTimeout == null then 0 else indexTimeout,
                                     if authoredTimeout == null then 0 else authoredTimeout),
    local provisionRequired = if migrationTimeout == 0 then null
                              else std.ceil(migrationTimeout / 1000) * m.longStatements + m.otherStepsSeconds,
    local authoredDeadline = std.objectHas(overrides, 'provisionDeadlineSeconds') && overrides.provisionDeadlineSeconds != null,
    local provisionDeadline = if provisionRequired == null || authoredDeadline then c.provisionDeadlineSeconds
                              else std.max(c.provisionDeadlineSeconds, provisionRequired),
    assert provisionRequired == null || provisionDeadline >= provisionRequired :
           'provisionDeadlineSeconds ' + provisionDeadline + ' is below the ' + provisionRequired + ' s the provision Job needs (migration statement timeout ' +
           migrationTimeout + ' ms x ' + m.longStatements + ' + other steps ' + m.otherStepsSeconds + ' s)',
    assert std.isNumber(maxConnections) && maxConnections == std.floor(maxConnections) &&
           maxConnections > clinicalReserved + superuserReserved && maxConnections <= 262143 :
           // 262143 is PostgreSQL's MAX_BACKENDS (2^18 - 1), the limit the server itself enforces; no fixed cap of our own
           // (C5(6), 2026-12-04: the budget follows K).
           'postgresMaxConnections must be an integer from 44 to 262143 (PostgreSQL MAX_BACKENDS), leaving at least one ordinary connection',
    assert std.isString(c.sourceCommit) && std.length(c.sourceCommit) == 40 && std.length([x for x in std.stringChars(c.sourceCommit) if !std.member(std.stringChars('0123456789abcdef'),x)]) == 0 : 'sourceCommit must be the full 40-hex commit',
    assert std.isString(c.images.app) && std.length(std.split(c.images.app, '@')) == 2 && std.startsWith(std.split(c.images.app, '@')[1], 'sha256:') && std.length(std.split(c.images.app, '@')[1]) == 71 : 'images.app requires an immutable manifest digest',
    assert std.isString(c.images.postgres) && std.length(std.split(c.images.postgres, '@')) == 2 && std.startsWith(std.split(c.images.postgres, '@')[1], 'sha256:') && std.length(std.split(c.images.postgres, '@')[1]) == 71 : 'images.postgres requires an explicit maintained PostgreSQL image digest',
    assert c.prefix == 'nsdemo' : 'source bootstrap supports only prefix nsdemo',

    local uid = 1000,
    local part = 'nightscout-multitenant',
    local labels(component) = {
      'app.kubernetes.io/name': 'nightscout',
      'app.kubernetes.io/part-of': part,
      'app.kubernetes.io/component': component,
    },
    local meta(name, component) = { name: name, namespace: ns, labels: labels(component) },

    // Compose: read_only, cap_drop ALL, no-new-privileges, user 1000.
    local hardened = {
      runAsUser: uid,
      runAsGroup: uid,
      runAsNonRoot: true,
      readOnlyRootFilesystem: true,
      allowPrivilegeEscalation: false,
      capabilities: { drop: ['ALL'] },
    },
    // OnRootMismatch: a remounted or snapshot-restored claim keeps its 0600 private files;
    // the default (Always) re-applies group bits on every mount and they are then refused.
    local podSecurity = { fsGroup: uid, fsGroupChangePolicy: 'OnRootMismatch', seccompProfile: { type: 'RuntimeDefault' } },
    // Compose tmpfs /tmp.
    local tmp = { name: 'tmp', emptyDir: { medium: 'Memory', sizeLimit: '16Mi' } },
    local tmpMount = { name: 'tmp', mountPath: '/tmp' },
    // The public demo CA (Compose ${NS_DEMO_STATE}/tls/ca.crt), from a Secret made at apply time.
    local ca = { name: 'ns-ca', secret: { secretName: 'ns-ca', defaultMode: 292 } },
    local caMount = { name: 'ns-ca', mountPath: '/run/ns-ca', readOnly: true },

    // Serving roles mount Secrets directly. Only the standalone UI preloader
    // needs its JSON files copied into a private memory-backed directory.
    local configVolumes(role) = [
      { name: 'secret-' + role, secret: { secretName: 'ns-config-' + role, defaultMode: 288 } },
      { name: 'config-' + role, emptyDir: { medium: 'Memory', sizeLimit: '1Mi' } },
    ],
    // The standalone UI reads a strict private env.json. The primer only
    // reads its public origin settings and mounts its Secret directly.
    local installUi = {
      name: 'install-config', image: c.images.app, imagePullPolicy: 'IfNotPresent',
      command: ['node', '-e', |||
        const fs=require('node:fs'),dir='/run/ns-config/ui/d';
        fs.mkdirSync(dir,{recursive:true,mode:0o700});
        for(const file of ['config.json','env.json']){
          fs.writeFileSync(dir+'/'+file,fs.readFileSync('/run/ns-secret/ui/'+file),{mode:0o400});
        }
      |||],
      securityContext: hardened,
      volumeMounts: [{ name: 'secret-ui', mountPath: '/run/ns-secret/ui', readOnly: true }, { name: 'config-ui', mountPath: '/run/ns-config/ui' }],
    },
    local secretMount(role) = { name: 'secret-' + role, mountPath: '/run/ns-config', readOnly: true },
    // The deployment signing secret (decision deployment-signing-secret): one Secret, seeded once
    // (scripts/secrets.sh), mounted only into the roles that issue tokens (api, admin,
    // tenant-admin; components.libsonnet keeps it for api and tenant-admin). No Vault path.
    local signing = { name: 'ns-signing', secret: { secretName: 'ns-signing-secret', defaultMode: 288 } },
    local signingMount = { name: 'ns-signing', mountPath: '/run/ns-signing', readOnly: true },
    local configMount(role) = { name: 'config-' + role, mountPath: '/run/ns-config', subPath: 'd', readOnly: true },

    local roleContainer(role, ports, extraEnv=[]) = {
      name: role,
      image: c.images.app,
      imagePullPolicy: 'IfNotPresent',
      command: ['node', 'deploy/multitenant/entrypoint.js', role],
      env: [{ name: 'NODE_EXTRA_CA_CERTS', value: '/run/ns-ca/ca.crt' }] + extraEnv,
      ports: ports,
      // Probes: components.libsonnet (httpGet on the role's private listener, /healthz/*).
      securityContext: hardened,
      volumeMounts: [
        secretMount(role),
        caMount,
        tmpMount,
        { name: 'ns-vault', mountPath: '/run/ns-vault', readOnly: true },
        signingMount,
      ],
    },

    local agentHcl = |||
      # Vault Agent for the Kubernetes binding. Paths only; no credential values.
      # Kubernetes auth (decision vault-agent-sidecar); one role for the deployment
      # (decision vault-one-approle-per-deployment applies to the login identity).
      pid_file = "/tmp/vault-agent.pid"
      disable_mlock = true
      exit_after_auth = false

      vault {
        address = "https://vault:8200"
        ca_cert = "/run/ns-ca/ca.crt"
      }

      auto_auth {
        method "kubernetes" {
          mount_path = "auth/kubernetes"
          config = {
            role = "%(role)s"
            token_path = "/var/run/secrets/vault/token"
          }
        }
        sink "file" {
          config = {
            path = "/run/ns-vault/token"
            mode = 0600
          }
        }
      }
    ||| % { role: c.prefix + '_vault_agent' },

    local vaultHcl = |||
      disable_mlock = true
      ui = false
      api_addr = "https://vault:8200"
      storage "file" { path = "/vault/file" }
      listener "tcp" {
        address = "0.0.0.0:8200"
        tls_cert_file = "/run/ns-tls/server.crt"
        tls_key_file = "/run/ns-tls/server.key"
      }
    |||,

    local roleNames = ['api', 'realtime', 'evaluator', 'tenant-admin'],

    namespace: { apiVersion: 'v1', kind: 'Namespace', metadata: { name: ns, labels: { 'app.kubernetes.io/part-of': part } } },

    // ---------------------------------------------------------------- backing stores
    postgres: {
      service: {
        apiVersion: 'v1',
        kind: 'Service',
        metadata: meta('postgres', 'postgres'),
        spec: { selector: labels('postgres'), ports: [{ name: 'pg', port: 5432, targetPort: 'pg' }] },
      },
      statefulset: {
        apiVersion: 'apps/v1',
        kind: 'StatefulSet',
        metadata: meta('postgres', 'postgres'),
        spec: {
          serviceName: 'postgres',
          replicas: 1,
          selector: { matchLabels: labels('postgres') },
          template: {
            metadata: { labels: labels('postgres') },
            spec: {
              enableServiceLinks: false,
              automountServiceAccountToken: false,
              containers: [{
                name: 'postgres',
                image: c.images.postgres,
                // Preserve docker-entrypoint.sh: it owns initdb before postgres starts.
                args: ['postgres', '-c', 'max_connections=' + maxConnections, '-c', 'reserved_connections=' + clinicalReserved,
                  // Statement statistics and I/O timing for capacity runs (the observer snapshots
                  // pg_stat_statements around steady state); the image ships the contrib module.
                  '-c', 'shared_preload_libraries=pg_stat_statements', '-c', 'track_io_timing=on'] +
                  std.flattenArrays([['-c', k + '=' + sizing.settings[k]] for k in std.objectFields(sizing.settings)]),
                env: [
                  { name: 'POSTGRES_DB', value: 'nightscout_compose_test' },
                  { name: 'POSTGRES_PASSWORD_FILE', value: '/run/secrets/postgres-password' },
                  // A fresh volume carries lost+found; initdb needs an empty directory.
                  { name: 'PGDATA', value: '/var/lib/postgresql/data/pgdata' },
                ] + (if $.postgresDataChecksums(c).enabled then [{ name: 'POSTGRES_INITDB_ARGS', value: '--data-checksums' }] else []),
                ports: [{ name: 'pg', containerPort: 5432 }],
                readinessProbe: { exec: { command: ['pg_isready', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres'] }, periodSeconds: 2, timeoutSeconds: 2, failureThreshold: 30 },
                volumeMounts: [
                  { name: 'data', mountPath: '/var/lib/postgresql/data' },
                  { name: 'postgres-password', mountPath: '/run/secrets', readOnly: true },
                  // Parallel query and hash joins allocate dynamic shared memory in /dev/shm; the
                  // container default (64 MB) refuses them on a 10k-tenant database ("could not
                  // resize shared memory segment ... No space left on device").
                  { name: 'dshm', mountPath: '/dev/shm' },
                ],
              }],
              volumes: [{ name: 'postgres-password', secret: { secretName: 'ns-postgres-password', defaultMode: 256 } },
                        { name: 'dshm', emptyDir: { medium: 'Memory', sizeLimit: std.toString(plan.postgresShmMiB) + 'Mi' } }],
            },
          },
          volumeClaimTemplates: [{ metadata: { name: 'data' }, spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: postgresClaim } } } }],
        },
      },
    },

    vault: {
      serviceAccount: { apiVersion: 'v1', kind: 'ServiceAccount', metadata: meta('vault', 'vault') },
      // Vault reviews the Agent's projected token with its own service-account token.
      tokenReview: {
        apiVersion: 'rbac.authorization.k8s.io/v1',
        kind: 'ClusterRoleBinding',
        metadata: { name: ns + '-vault-tokenreview', labels: labels('vault') },
        roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: 'system:auth-delegator' },
        subjects: [{ kind: 'ServiceAccount', name: 'vault', namespace: ns }],
      },
      config: { apiVersion: 'v1', kind: 'ConfigMap', metadata: meta('vault-config', 'vault'), data: { 'demo.hcl': vaultHcl } },
      service: {
        apiVersion: 'v1',
        kind: 'Service',
        metadata: meta('vault', 'vault'),
        spec: { selector: labels('vault'), ports: [{ name: 'vault', port: 8200, targetPort: 'vault' }] },
      },
      // Bootstrap reaches the sealed (not ready) Vault here. A ClusterIP name resolves from the
      // moment the Service exists. A headless name resolves only once the Pod address is
      // published, and for a few seconds the CoreDNS replicas can disagree: bootstrap retries only
      // its first Vault call, so a later NXDOMAIN left Vault sealed (fixture-restore fault 1).
      bootstrapService: {
        apiVersion: 'v1',
        kind: 'Service',
        metadata: meta('vault-bootstrap', 'vault'),
        spec: { publishNotReadyAddresses: true, selector: labels('vault'), ports: [{ name: 'vault', port: 8200, targetPort: 'vault' }] },
      },
      // The unseal key, alone (DAY2-RESILIENCE): the unseal sidecar mounts it so a restarted or rescheduled Vault unseals
      // itself with no operator step. The render creates the Secret with NO data, so `apply` never owns, and never clears, the
      // key the provision step `vault-unseal-custody` patched into it (a client-side apply leaves fields the manifest does not
      // name); the step's Role holds `get, patch` on this one name and no `create`. A cold backup does not carry it
      // (scripts/cold-backup.js deploymentSecret): a restore re-derives it from provision-state. A key beside Vault suits the lab;
      // production uses a KMS, transit or an HSM.
      unsealSecret: { apiVersion: 'v1', kind: 'Secret', metadata: meta($.unsealSecretName, 'vault'), type: 'Opaque' },
      statefulset: {
        apiVersion: 'apps/v1',
        kind: 'StatefulSet',
        metadata: meta('vault', 'vault'),
        spec: {
          serviceName: 'vault',
          replicas: 1,
          selector: { matchLabels: labels('vault') },
          template: {
            metadata: { labels: labels('vault') },
            spec: {
              enableServiceLinks: false,
              serviceAccountName: 'vault',
              // The Vault server reviews Agent tokens with its own service-account token; the unseal sidecar gets none
              // (no token volume is mounted in it, so a compromised sidecar has no Kubernetes API identity).
              automountServiceAccountToken: false,
              // The image runs as its vault user (uid 100, gid 1000) and chowns nothing, so a
              // block volume (fixture or existing claim) is writable only through its group.
              securityContext: { fsGroup: 1000, fsGroupChangePolicy: 'OnRootMismatch' },
              initContainers: [{
                // Native sidecar (restartPolicy Always): every 5 s, when Vault is initialized and sealed, unseal it from the
                // key file. It logs `unsealed` once per unseal and `waiting for the unseal key` once per wait.
                name: 'unseal',
                image: c.images.vault,
                restartPolicy: 'Always',
                command: ['sh', '-c', |||
                  waiting=0
                  while true; do
                    vault status >/dev/null 2>&1
                    if [ "$?" -eq 2 ]; then
                      if [ -s /run/ns-unseal/key ]; then
                        waiting=0
                        # `vault operator unseal` takes no stdin key (`-` is sent literally); sys/unseal reads it from the file.
                        # The error text never carries the key.
                        if out=$(vault write -f sys/unseal key=@/run/ns-unseal/key 2>&1 >/dev/null); then echo unsealed; else echo "unseal failed: $out"; fi
                      elif [ "$waiting" -eq 0 ]; then
                        waiting=1
                        echo 'waiting for the unseal key'
                      fi
                    fi
                    sleep 5
                  done
                |||],
                env: [
                  { name: 'VAULT_ADDR', value: 'https://127.0.0.1:8200' },
                  { name: 'VAULT_CACERT', value: '/run/ns-ca/ca.crt' },
                  { name: 'VAULT_TLS_SERVER_NAME', value: 'vault' },
                ],
                securityContext: { runAsUser: 100, runAsGroup: 1000, runAsNonRoot: true, readOnlyRootFilesystem: true, allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } },
                volumeMounts: [{ name: 'unseal', mountPath: '/run/ns-unseal', readOnly: true }, caMount],
              }],
              containers: [{
                name: 'vault',
                image: c.images.vault,
                args: ['vault', 'server', '-config=/vault/config/demo.hcl'],
                ports: [{ name: 'vault', containerPort: 8200 }],
                readinessProbe: {
                  httpGet: { scheme: 'HTTPS', port: 'vault', path: '/v1/sys/health?uninitcode=200' },
                  periodSeconds: 2, timeoutSeconds: 2, failureThreshold: 1,
                },
                volumeMounts: [
                  { name: 'data', mountPath: '/vault/file' },
                  { name: 'logs', mountPath: '/vault/logs' },
                  { name: 'tls', mountPath: '/run/ns-tls', readOnly: true },
                  caMount,
                  { name: 'config', mountPath: '/vault/config', readOnly: true },
                  { name: 'kube-api', mountPath: '/var/run/secrets/kubernetes.io/serviceaccount', readOnly: true },
                ],
              }],
              volumes: [
                { name: 'logs', emptyDir: { sizeLimit: '16Mi' } },
                // Compose mounts server.key 0644 because the image drops to its own uid.
                { name: 'tls', secret: { secretName: 'ns-vault-tls', defaultMode: 292, items: [{ key: 'server.crt', path: 'server.crt' }, { key: 'server.key', path: 'server.key' }] } },
                ca,
                { name: 'config', configMap: { name: 'vault-config' } },
                // 0440: readable through the pod's fsGroup by the sidecar's uid only.
                { name: 'unseal', secret: { secretName: $.unsealSecretName, defaultMode: 288 } },
                // The server's own service-account credential, mounted at the path Vault's Kubernetes auth reads.
                { name: 'kube-api', projected: { defaultMode: 288, sources: [
                  { serviceAccountToken: { path: 'token', expirationSeconds: 3600 } },
                  { configMap: { name: 'kube-root-ca.crt', items: [{ key: 'ca.crt', path: 'ca.crt' }] } },
                  { downwardAPI: { items: [{ path: 'namespace', fieldRef: { fieldPath: 'metadata.namespace' } }] } },
                ] } },
              ],
            },
          },
          volumeClaimTemplates: [{ metadata: { name: 'data' }, spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: c.storage.vault } } } }],
        },
      },
    },

    // ---------------------------------------------------------------- role Pod template
    // The shared source of every role workload; components.libsonnet renders one workload per
    // role from it. Not rendered itself.
    roleTemplate:: {
      serviceAccount: { apiVersion: 'v1', kind: 'ServiceAccount', metadata: meta(c.vaultAgent.serviceAccount, 'api'), automountServiceAccountToken: false },
      agentConfig: { apiVersion: 'v1', kind: 'ConfigMap', metadata: meta('vault-agent-config', 'api'), data: { 'agent.hcl': agentHcl } },
      spec: {
      serviceAccountName: c.vaultAgent.serviceAccount,
      automountServiceAccountToken: false,
      // Service links would inject API_PORT=tcp://... into every container and collide
      // with the roles' own <ROLE>_PORT settings.
      enableServiceLinks: false,
      securityContext: podSecurity,
      terminationGracePeriodSeconds: c.terminationGraceSeconds,
      initContainers: [
        // Native sidecar (restartPolicy Always): starts before the roles and the startup
        // probe holds them until the sink has a token (Compose: depends_on healthy).
        {
          name: 'vault-agent',
          image: c.images.vault,
          restartPolicy: 'Always',
          args: ['vault', 'agent', '-config=/vault/config/agent.hcl'],
          env: [
            { name: 'VAULT_ADDR', value: 'https://vault:8200' },
            { name: 'VAULT_CACERT', value: '/run/ns-ca/ca.crt' },
            { name: 'SKIP_SETCAP', value: '1' },
          ],
          startupProbe: { exec: { command: ['test', '-s', '/run/ns-vault/token'] }, periodSeconds: 2, failureThreshold: 45 },
          securityContext: hardened,
          volumeMounts: [
            { name: 'vault-agent-config', mountPath: '/vault/config', readOnly: true },
            { name: 'ns-vault', mountPath: '/run/ns-vault' },
            { name: 'vault-token', mountPath: '/var/run/secrets/vault', readOnly: true },
            caMount,
            tmpMount,
          ],
        },
      ],
      containers: [
        roleContainer('api', [{ name: 'http-api', containerPort: 1337 }]),
        roleContainer('realtime', [{ name: 'http-realtime', containerPort: 1339 }]),
        roleContainer('evaluator', []),
        // The owner plane (1341): a container port only; no Service, and the
        // NetworkPolicy admits nothing to it.
        roleContainer('tenant-admin', [{ name: 'int-owner', containerPort: 1341 }]),
      ],
      volumes: [configVolumes(r)[0] for r in roleNames] + [
        // serve.internal sockets: pod-private, never shared with another Pod.
        { name: 'ns-vault', emptyDir: { medium: 'Memory', sizeLimit: '1Mi' } },
        {
          name: 'vault-token',
          projected: { defaultMode: 256, sources: [{ serviceAccountToken: { audience: c.vaultAgent.audience, expirationSeconds: 3600, path: 'token' } }] },
        },
        { name: 'vault-agent-config', configMap: { name: 'vault-agent-config' } },
        signing,
        ca,
        tmp,
      ],
    },
    },

    // ---------------------------------------------------------------- admin plane
    admin: {
      // Compose overlay: ADMIN_HOSTNAME=admin (its own private address), ADMIN_PORT=1342, the
      // non-loopback acknowledgement, no published port, no nginx route.
      deployment: {
        apiVersion: 'apps/v1',
        kind: 'Deployment',
        metadata: meta('admin', 'admin'),
        spec: {
          replicas: 1,
          strategy: { type: 'Recreate' },
          selector: { matchLabels: labels('admin') },
          template: {
            metadata: { labels: labels('admin') },
            spec: {
              automountServiceAccountToken: false,
              enableServiceLinks: false,
              securityContext: podSecurity,
              initContainers: [],
              containers: [{
                name: 'admin',
                image: c.images.app,
                imagePullPolicy: 'IfNotPresent',
                // Source-owned registry admin, with only the private bind address adapted.
                command: ['node', 'deploy/multitenant/entrypoint.js', 'admin'],

                ports: [{ name: 'int-admin', containerPort: 1342 }],
                env: [
                  { name: 'NODE_EXTRA_CA_CERTS', value: '/run/ns-ca/ca.crt' },
                  { name: 'NS_VAULT_ADDR', value: 'https://vault:8200' },
                  // The deployment signing secret Secret (decision deployment-signing-secret).
                  { name: 'NS_SIGNING_SECRET_FILE', value: '/run/ns-signing/signing-secret' },
                  { name: 'ADMIN_HOSTNAME', valueFrom: { fieldRef: { fieldPath: 'status.podIP' } } },
                  { name: 'ADMIN_PORT', value: '1342' }, { name: 'ADMIN_INSECURE_BIND_ACKNOWLEDGED', value: 'true' },
                  // The legacy move controller (core lib/legacy-move), as Compose's admin: on when the seeded
                  // migration login's document (ns_migration_pg) is in ns-config-admin. The legacy adapter is the
                  // operator's command; unset, core answers MIGRATION_TOOL_UNCONFIGURED.
                  { name: 'NS_MIGRATION_MULTITENANT_URL', value: 'http://api:1337' },
                  { name: 'NS_MIGRATION_COMPARATOR', value: 'node bin/nightscout.js compare' },
                  // The cohort history load (core C6(3), ruled 2026-12-01): admin's child, writing as the migration
                  // login. The wrapper takes its target from ns_migration_pg and core's layout (hence the storage
                  // keys schema, as Compose's admin has it); no connection string is rendered. Archives go to a
                  // disk-backed scratch volume; each cohort tenant's root secret (<id>) and legacy environment
                  // (<id>.json) come from the optional Secret ns-migration-cohort, which the operator creates.
                  { name: 'NS_MIGRATION_LOADER', value: 'node deploy/multitenant/load-as-migration.js' },
                  { name: 'NS_STORAGE_KEYS_NAMESPACE', value: c.storageKeysNamespace },
                  { name: 'NS_MIGRATION_OUTPUT_DIR', value: '/run/ns-migration-out' },
                  { name: 'NS_MIGRATION_CREDENTIALS_DIR', value: '/run/ns-migration-cohort' },
                  { name: 'NS_MIGRATION_SETTINGS_DIR', value: '/run/ns-migration-cohort' },
                ],
                readinessProbe: { httpGet: { path: '/v1/openapi.json', port: 'int-admin' }, periodSeconds: 2, timeoutSeconds: 3, failureThreshold: 30 },
                securityContext: hardened,
                volumeMounts: [secretMount('admin'), signingMount, caMount, tmpMount,
                               { name: 'migration-out', mountPath: '/run/ns-migration-out' },
                               { name: 'migration-cohort', mountPath: '/run/ns-migration-cohort', readOnly: true }],
              }],
              volumes: [configVolumes('admin')[0], signing, ca, tmp,
                        { name: 'migration-out', emptyDir: { sizeLimit: '1Gi' } },
                        { name: 'migration-cohort', secret: { secretName: 'ns-migration-cohort', defaultMode: 288, optional: true } }],
            },
          },
        },
      },
      service: {
        apiVersion: 'v1',
        kind: 'Service',
        metadata: meta('admin', 'admin'),
        spec: { type: 'ClusterIP', selector: labels('admin'), ports: [{ name: 'admin', port: 1342, targetPort: 'int-admin' }] },
      },
    },

    // ---------------------------------------------------------------- pages and edge
    ui: {
      deployment: {
        apiVersion: 'apps/v1',
        kind: 'Deployment',
        metadata: meta('ui', 'ui'),
        spec: {
          replicas: 1,
          strategy: { type: 'Recreate' },
          selector: { matchLabels: labels('ui') },
          template: {
            metadata: { labels: labels('ui') },
            spec: {
              automountServiceAccountToken: false,
              enableServiceLinks: false,
              securityContext: podSecurity,
              initContainers: [installUi],
              containers: [{
                name: 'ui',
                image: c.images.app,
                imagePullPolicy: 'IfNotPresent',
                command: ['node', '-r', './deploy/multitenant/load-env.js', 'deploy/multitenant/ui.js'],
                env: [
                  { name: 'NODE_EXTRA_CA_CERTS', value: '/run/ns-ca/ca.crt' },
                  { name: 'UI_HOSTNAME', value: '0.0.0.0' },
                  { name: 'UI_PORT', value: '1340' },
                  { name: 'UI_PUBLIC_CONFIG', value: '/run/ns-config/config.json' },
                ],
                ports: [{ name: 'http-ui', containerPort: 1340 }],
                readinessProbe: { httpGet: { path: '/healthz', port: 'http-ui' }, periodSeconds: 2, timeoutSeconds: 2, failureThreshold: 30 },
                securityContext: hardened,
                volumeMounts: [configMount('ui'), tmpMount],
              }],
              volumes: configVolumes('ui') + [tmp],
            },
          },
        },
      },
      service: {
        apiVersion: 'v1',
        kind: 'Service',
        metadata: meta('ui', 'ui'),
        spec: { selector: labels('ui'), ports: [{ name: 'http', port: 1340, targetPort: 'http-ui' }] },
      },
    },

    edge: {
      config: {
        apiVersion: 'v1',
        kind: 'ConfigMap',
        metadata: meta('edge-nginx', 'edge'),
        // Default source bytes stay exact; selected edge settings change only two directives.
        data: { 'nginx.conf': (import 'edge-configuration.libsonnet').render(importstr '../../assets/nginx.conf', c.edge) },
      },
      deployment: {
        apiVersion: 'apps/v1',
        kind: 'Deployment',
        metadata: meta('edge', 'edge'),
        spec: {
          replicas: 1,
          strategy: { type: 'Recreate' },
          selector: { matchLabels: labels('edge') },
          template: {
            metadata: { labels: labels('edge') },
            spec: {
              automountServiceAccountToken: false,
              enableServiceLinks: false,
              containers: [{
                name: 'nginx',
                image: c.images.nginx,
                ports: [{ name: 'http-edge', containerPort: 8080 }],
                readinessProbe: { tcpSocket: { port: 'http-edge' }, periodSeconds: 2 },
                volumeMounts: [{ name: 'nginx', mountPath: '/etc/nginx/nginx.conf', subPath: 'nginx.conf', readOnly: true }],
              }],
              volumes: [{ name: 'nginx', configMap: { name: 'edge-nginx' } }],
            },
          },
        },
      },
      // The consumer entry: the one Service meant to be reachable from outside the namespace.
      service: {
        apiVersion: 'v1',
        kind: 'Service',
        metadata: meta('edge', 'edge') + { annotations: { 'nightscout.org/consumer-entry': 'true' } },
        spec: { type: c.edge.serviceType, selector: labels('edge'), ports: [{ name: 'http', port: c.edge.port, targetPort: 'http-edge' }] },
      },
    },

    // ---------------------------------------------------------------- provisioning
    provision: {
      state: {
        apiVersion: 'v1',
        kind: 'PersistentVolumeClaim',
        metadata: meta('provision-state', 'provision'),
        spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: c.storage.provisionState } } },
      },
      scripts: {
        apiVersion: 'v1',
        kind: 'ConfigMap',
        metadata: meta('provision-scripts', 'provision'),
        data: {
          'vault-kubernetes-auth.js': importstr '../../ops/vault-kubernetes-auth.js',
          'vault-unseal-custody.js': importstr '../../ops/vault-unseal-custody.js',
        },
      },
      // The step vault-unseal-custody (below) is the only Kubernetes API client in the Job: its own ServiceAccount, and a Role
      // that reads and patches the one Secret ns-vault-unseal by name. No create (RBAC cannot scope create by name), list or
      // watch, so it cannot enumerate or read any other Secret in the namespace.
      custodyServiceAccount: { apiVersion: 'v1', kind: 'ServiceAccount', metadata: meta($.custodyName, 'provision'), automountServiceAccountToken: false },
      custodyRole: {
        apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'Role', metadata: meta($.custodyName, 'provision'),
        rules: [{ apiGroups: [''], resources: ['secrets'], resourceNames: [$.unsealSecretName], verbs: ['get', 'patch'] }],
      },
      custodyBinding: {
        apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'RoleBinding', metadata: meta($.custodyName, 'provision'),
        roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: $.custodyName },
        subjects: [{ kind: 'ServiceAccount', name: $.custodyName, namespace: ns }],
      },
      // Explicit provisioning, separate from serving startup: wait for PostgreSQL, create the roles,
      // schemas and Vault tokens from the seeded credentials, then configure Vault Kubernetes auth.
      // No retry (backoffLimit 0) so an uncertain result is never re-run silently. The Job writes no
      // role document and holds nothing for export; it completes when Kubernetes auth is configured.
      job: {
        apiVersion: 'batch/v1',
        kind: 'Job',
        metadata: meta('provision', 'provision'),
        spec: {
          backoffLimit: 0,
          activeDeadlineSeconds: provisionDeadline,
          template: {
            metadata: { labels: labels('provision') },
            spec: {
              restartPolicy: 'Never',
              // Only the step vault-unseal-custody mounts a Kubernetes API credential (the `kube-api` volume below).
              serviceAccountName: $.custodyName,
              automountServiceAccountToken: false,
              enableServiceLinks: false,
              securityContext: podSecurity,
              local step(name, command, env) = {
                name: name,
                image: c.images.app,
                imagePullPolicy: 'IfNotPresent',
                command: command,
                env: [
                  { name: 'NODE_EXTRA_CA_CERTS', value: '/run/ns-ca/ca.crt' },
                  { name: 'VAULT_ADDR', value: if name == 'vault-kubernetes-auth' then 'https://vault-bootstrap:8200' else 'https://vault:8200' },
                  { name: 'NS_BOOTSTRAP_OUTPUT', value: '/state' },
                  { name: 'NS_SOURCE_COMMIT', value: c.sourceCommit },
                  { name: 'NS_DEPLOY_COMMIT', value: if c.imageDeployCommit == null then c.sourceCommit else c.imageDeployCommit },
                ] + env,
                securityContext: hardened,
                volumeMounts: [
                  { name: 'state', mountPath: '/state' },
                  caMount,
                  { name: 'scripts', mountPath: '/run/ns-overlay', readOnly: true },
                  tmpMount,
                ] + (if name == 'bootstrap' then [
                  { name: 'postgres-password', mountPath: '/run/secrets', readOnly: true },
                  { name: 'credentials-postgres', mountPath: '/run/ns-credentials/postgres', readOnly: true },
                  { name: 'credentials-vault', mountPath: '/run/ns-credentials/vault', readOnly: true },
                  // The legacy move controller's login (Compose migration.js ensure): bootstrap creates it when seeded.
                  { name: 'credentials-migration', mountPath: '/run/ns-credentials/migration', readOnly: true },
                ] else []),
              },
              initContainers: [
                // Bootstrap checks the Vault API itself, including when the store is sealed, but
                // retries only its first call: wait until both stores accept connections, so a
                // Vault Pod that starts after bootstrap (late volume attach) is not a terminal error.
                step('wait-stores', ['node', '-e', |||
                  const net=require('node:net');
                  const up=(host,port)=>new Promise(r=>{const s=net.connect({host,port});s.setTimeout(1500);s.once('connect',()=>{s.end();r(true)});s.once('timeout',()=>{s.destroy();r(false)});s.once('error',()=>r(false));});
                  // The Job's activeDeadlineSeconds covers the entire provision operation.
                  (async () => {
                    while (!(await up('postgres', 5432) && await up('vault-bootstrap', 8200))) {
                      await new Promise(resolve => setTimeout(resolve, 2000));
                    }
                  })();
                |||], []),
                step('bootstrap', ['node', 'deploy/multitenant/bootstrap.js'], [
                  { name: 'NS_COMPOSE_BOOTSTRAP', value: '1' },
                  { name: 'NS_BOOTSTRAP_VAULT_ADDR', value: 'https://vault-bootstrap:8200' },
                  { name: 'NS_INPUT_TRANSPORT', value: c.inputTransport },
                ] + (if authoredTimeout == null then [] else [
                  { name: 'NS_MIGRATION_STATEMENT_TIMEOUT_MS', value: std.toString(authoredTimeout) },
                ]) + (if indexTimeout == null then [] else [
                  { name: 'NS_MIGRATION_INDEX_BUILD_TIMEOUT_MS', value: std.toString(indexTimeout) },
                ]) + (if c.slices.evaluator > 1 then [
                  { name: 'NS_EVALUATOR_WORKERS', value: std.toString(c.slices.evaluator) },
                ] else []) + [
                  { name: 'NS_API_REPLICAS', value: '1' },
                  { name: 'NS_POSTGRES_HOST', value: 'postgres' },
                  { name: 'NS_POSTGRES_DATABASE', value: 'nightscout_compose_test' },
                  { name: 'NS_POSTGRES_PASSWORD_FILE', value: '/run/secrets/postgres-password' },
                  { name: 'NS_CREDENTIALS_DIR', value: '/run/ns-credentials' },
                ] + [
                  { name: 'NS_STORAGE_KEYS_NAMESPACE', value: c.storageKeysNamespace },
                ]),
                // After bootstrap has initialized and unsealed Vault: copy the unseal key, alone, from the Job's state into the Secret
                // the vault sidecar mounts (ops/vault-unseal-custody.js). The cluster's CA replaces the demo CA for this step only.
                step('vault-unseal-custody', ['node', '/run/ns-overlay/vault-unseal-custody.js'], [
                  { name: 'NS_UNSEAL_NAMESPACE', valueFrom: { fieldRef: { fieldPath: 'metadata.namespace' } } },
                  { name: 'NS_UNSEAL_OBJECT', value: $.unsealSecretName },
                  { name: 'NS_UNSEAL_TOKEN_FILE', value: '/run/ns-kube/token' },
                ]) + {
                  env: [e for e in super.env if e.name != 'NODE_EXTRA_CA_CERTS'] + [{ name: 'NODE_EXTRA_CA_CERTS', value: '/run/ns-kube/ca.crt' }],
                  volumeMounts: [m for m in super.volumeMounts if m.name != 'ns-ca'] + [{ name: 'kube-api', mountPath: '/run/ns-kube', readOnly: true }],
                },
              ],
              containers: [
                step('vault-kubernetes-auth', ['node', '/run/ns-overlay/vault-kubernetes-auth.js', 'provision'], [
                  { name: 'NS_VAULT_K8S_AUTH', value: '1' },
                  { name: 'NS_VAULT_K8S_NAMESPACE', valueFrom: { fieldRef: { fieldPath: 'metadata.namespace' } } },
                  { name: 'NS_VAULT_K8S_SERVICE_ACCOUNT', value: c.vaultAgent.serviceAccount },
                  { name: 'NS_VAULT_K8S_AUDIENCE', value: c.vaultAgent.audience },
                  { name: 'NS_VAULT_AGENT_TOKEN_TTL', value: c.vaultAgent.tokenTtl },
                  { name: 'NS_VAULT_AGENT_TOKEN_MAX_TTL', value: c.vaultAgent.tokenMaxTtl },
                ]),
              ],
              volumes: [
                { name: 'state', persistentVolumeClaim: { claimName: 'provision-state' } },
                { name: 'postgres-password', secret: { secretName: 'ns-postgres-password', defaultMode: 288 } },
                // Seeded before apply; only this Job mounts them.
                { name: 'credentials-postgres', secret: { secretName: 'ns-credentials-postgres', defaultMode: 288 } },
                { name: 'credentials-vault', secret: { secretName: 'ns-credentials-vault', defaultMode: 288 } },
                // optional: a fixture restored from before the migration login has no such Secret; bootstrap then
                // creates no migration login and admin renders without the move controller (Compose: not seeded).
                { name: 'credentials-migration', secret: { secretName: 'ns-credentials-migration', defaultMode: 288, optional: true } },
                ca,
                { name: 'scripts', configMap: { name: 'provision-scripts' } },
                // The custody step's Kubernetes API credential: this ServiceAccount's token and the cluster CA.
                { name: 'kube-api', projected: { defaultMode: 256, sources: [
                  { serviceAccountToken: { path: 'token', expirationSeconds: 3600 } },
                  { configMap: { name: 'kube-root-ca.crt', items: [{ key: 'ca.crt', path: 'ca.crt' }] } },
                ] } },
                tmp,
              ],
            },
          },
        },
      },
    },

    // The lab client writes its private results to its own claim, where an in-cluster consumer
    // mounts them; nothing waits for an export.
    local clientJob(jobName, command, extra={}) = {
      job: {
        apiVersion: 'batch/v1', kind: 'Job', metadata: meta(jobName, 'operator'),
        spec: { suspend: true, backoffLimit: 0, activeDeadlineSeconds: c.provisionDeadlineSeconds,
          template: { metadata: { labels: labels('operator') }, spec: {
            restartPolicy: 'Never', automountServiceAccountToken: false, enableServiceLinks: false,
            securityContext: podSecurity,

            containers: [{
              name: jobName, image: c.images.app, imagePullPolicy: 'IfNotPresent', securityContext: hardened,
              command: command,
              volumeMounts: [{ name: 'secret-primer', mountPath: '/run/ns-primer', readOnly: true }, tmpMount] + std.get(extra, 'mounts', []),
            } + std.get(extra, 'container', {})],
            volumes: [configVolumes('primer')[0]] + [tmp] + std.get(extra, 'volumes', []),
          } },
        },
      },
    } + std.get(extra, 'objects', {}),
    primer: clientJob('primer', ['sh', '-euc', 'exec node deploy/multitenant/prime.js provision --tenant-count "$NS_DEMO_TENANTS" --concurrency "$NS_PRIMER_CONCURRENCY"'], {
      container: {
        env: [{ name: 'NS_DEMO_TENANTS', value: std.toString(c.tenantCount) },
              { name: 'NS_PRIMER_CONCURRENCY', value: std.toString(std.get(c, 'primerConcurrency', 4)) },
              { name: 'NS_PRIMER_STATE', value: '/run/ns-client' }, { name: 'NS_PRIMER_CONFIG', value: '/run/ns-primer/config.json' }],
      },
      mounts: [{ name: 'client-state', mountPath: '/run/ns-client' }],
      volumes: [{ name: 'client-state', persistentVolumeClaim: { claimName: 'primer-results' } }],
      objects: {
        results: {
          apiVersion: 'v1', kind: 'PersistentVolumeClaim', metadata: meta('primer-results', 'operator'),
          spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: c.storage.primerResults } } },
        },
      },
    }),
    // ---------------------------------------------------------------- network policy
    // Compose: one internal backend network plus a published edge. Here the namespace denies
    // ingress by default and admits each path the Compose topology uses. Enforcement depends on
    // the cluster's network plugin.
    networkPolicies: {
      local np(name, podSelector, from, ports) = {
        apiVersion: 'networking.k8s.io/v1',
        kind: 'NetworkPolicy',
        metadata: meta(name, 'network'),
        spec: { podSelector: podSelector, policyTypes: ['Ingress'], ingress: [{ from: from, ports: ports }] },
      },
      local sel(component) = { podSelector: { matchLabels: { 'app.kubernetes.io/component': component } } },
      defaultDeny: {
        apiVersion: 'networking.k8s.io/v1',
        kind: 'NetworkPolicy',
        metadata: meta('default-deny-ingress', 'network'),
        spec: { podSelector: {}, policyTypes: ['Ingress'] },
      },
      edgeIn: np('edge-ingress', { matchLabels: labels('edge') }, [{ ipBlock: { cidr: '0.0.0.0/0' } }], [{ port: 8080, protocol: 'TCP' }]),
      uiFromEdge: np('ui-from-edge', { matchLabels: labels('ui') }, [sel('edge')], [{ port: 1340, protocol: 'TCP' }]),
      adminFromOperator: np('admin-from-operator', { matchLabels: labels('admin') }, [sel('operator')], [{ port: 1342, protocol: 'TCP' }]),
      // postgresFromApp and vaultFromApp: per role, in components.libsonnet.
    },

    // ---------------------------------------------------------------- inventory (not applied)
    // Rendering facts check/invariants.js reads. Tanka ignores non-manifests.
    inventory:: {
      prefix: c.prefix,
      sourceCommit: c.sourceCommit,
      slices: c.slices,
      connectionBudget: plan,
    },
  },

  // Platform binding only: no role document construction or application lifecycle logic here.
  new(overrides)::
    local c = $.config(overrides);
    local original = $.raw(overrides);
    local budget = import 'connection-budget.libsonnet';
    local plan = budget.plan(c);
    // Planned requests: the evaluator from its owned tenants, PostgreSQL from max_connections.
    // A 1k or 3k tier's roleRequests (per-slice use at the ruled K) replace the typical request; authored
    // resources still win. The evaluator's memory stays the residentMax plan; api's follows the roster.
    local tier = $.postgresSizing(c);
    local roleRequests = if tier == null then {} else tier.roleRequests;
    local typical = std.mergePatch(import 'typical-requests.json', roleRequests) + {
      evaluator+: { memory: budget.quantity(plan.evaluator.memoryRequestMiB) },
      api+: { memory: budget.quantity(plan.api.memoryRequestMiB) },
      // realtime: the tier's request, else the busiest-slice line; edge: the line through the measured tiers (connection-budget.libsonnet).
      realtime+: { memory: budget.quantity(plan.realtime.memoryRequestMiB) },
      nginx+: { memory: budget.quantity(plan.edge.memoryRequestMiB) },
      postgres+: { memory: budget.quantity(budget.mib(super.memory) + plan.postgresMemoryMiB) },
    };
    assert std.member(['limits-v1', 'requests-v1'], c.resourceAccounting) : 'unknown resource accounting';
    // A tier's requests, never below the planned memory (max_connections and /dev/shm).
    local sizedPostgres = if tier == null || tier.requests == null then typical.postgres else typical.postgres + {
      cpu: tier.requests.cpu,
      memory: budget.quantity(std.max(budget.mib(tier.requests.memory), budget.mib(typical.postgres.memory))),
    };
    assert c.postgresNode == null || $.postgresPlacement(c) != null;
    local raw = (import 'components.libsonnet').render(original, c);
    local collect(v) = if std.isArray(v) then std.flattenArrays([collect(x) for x in v]) else if !std.isObject(v) then [] else if std.objectHas(v, 'apiVersion') && std.objectHas(v, 'kind') then [v] else std.flattenArrays([collect(v[k]) for k in std.objectFields(v)]);
    assert std.member(['standard', 'existing-capacity'], c.profile) : 'unknown profile';
    assert std.member(['dynamic', 'disposable', 'existing-claim'], c.storage.mode) : 'unknown storage mode';
    assert c.profile != 'existing-capacity' || (c.storage.mode != 'dynamic' && c.edge.serviceType == 'ClusterIP') : 'existing-capacity forbids dynamic storage and public Services';
    assert std.isNumber(c.tenantCount) && c.tenantCount == std.floor(c.tenantCount) && c.tenantCount >= 1 && c.tenantCount <= 9007199254740991 : 'tenantCount must be positive';
    local ownership = { 'nightscout.org/run-id': c.runId };
    local identity = {
      'nightscout.org/source-commit': c.sourceCommit,
      'nightscout.org/image-deploy-commit': if c.imageDeployCommit == null then c.sourceCommit else c.imageDeployCommit,
      'nightscout.org/binding-identity': c.bindingIdentity,
      'nightscout.org/app-image': c.images.app,
    };
    local stateVolume(key, name) =
      if c.storage.mode == 'disposable' then { name: name, emptyDir: { sizeLimit: c.storage[key] } }
      else { name: name, persistentVolumeClaim: { claimName: c.storage.claims[key] } };
    // The node command with its V8 heap ceiling (never NODE_OPTIONS, which the private role environment refuses): the flag is
    // heapShareOfLimit x the container's memory limit.
    local heapCommand(command, limitMiB) =
      ['node', '--max-old-space-size=' + std.toString(budget.heapFor(limitMiB))] + [a for a in command[1:] if !std.startsWith(a, '--max-old-space-size=')];
    local decorate(v) =
      if std.isArray(v) then [decorate(x) for x in v]
      else if !std.isObject(v) then v
      else if std.objectHas(v, 'apiVersion') && std.objectHas(v, 'kind') then
        local base = if v.kind == 'StatefulSet' && c.storage.mode != 'dynamic' then v + { spec: { [k]: v.spec[k] for k in std.objectFields(v.spec) if k != 'volumeClaimTemplates' } } else v;
        base + { metadata+: { labels+: ownership, annotations+: identity } } +
        (if std.member(['Deployment', 'StatefulSet', 'Job', 'CronJob'], v.kind) then
          local name = v.metadata.name;
          // A CronJob's Pod template is its Job template's.
          local spec = if v.kind == 'CronJob' then v.spec.jobTemplate.spec.template.spec else v.spec.template.spec;
          local workload = name;
          local authoredOf(rk) = if std.objectHas(overrides, 'resources') && std.objectHas(overrides.resources, rk) then overrides.resources[rk] else {};
          // Every long-running Node role (a Deployment or StatefulSet container running `node` from the application image) gets a
          // memory limit of memoryLimitFactor x its request and a V8 heap ceiling of heapShareOfLimit x that limit
          // (connection-budget.libsonnet): the heap derives from the limit, never from the node, so a role over its limit is
          // restarted alone. An authored limit replaces the factor, the heap follows it, and a limit below the request refuses.
          local isNodeRole(x, key) = key == 'containers' && std.member(['Deployment', 'StatefulSet'], v.kind) && std.objectHas(x, 'command') &&
                                     std.length(x.command) > 0 && x.command[0] == 'node' && x.image == c.images.app;
          local shape(x, key) =
            // socket-edge runs the ui container name: its own request key, falling back to an authored `ui`.
            local rk = if workload == 'socket-edge' && x.name == 'ui' then 'socket-edge' else x.name;
            local authored = if rk == 'socket-edge' && !(std.objectHas(overrides, 'resources') && std.objectHas(overrides.resources, rk)) then authoredOf('ui') else authoredOf(rk);
            local optOut = std.objectHas(authored, 'limits') && authored.limits == null;
            local node = isNodeRole(x, key);
            if c.resourceAccounting != 'requests-v1' then
              local selected = c.resources[x.name];
              local limitMiB = if std.objectHas(selected, 'limits') && std.objectHas(selected.limits, 'memory') then budget.mib(selected.limits.memory) else null;
              local requestMiB = budget.mib(selected.requests.memory);
              x + { resources: selected } + (if node then { command: heapCommand(x.command, if limitMiB != null then limitMiB else budget.limitFor(requestMiB)) } else {})
            else
              local requests = std.mergePatch(if rk == 'postgres' then sizedPostgres else typical[rk], std.get(authored, 'requests', {}));
              local requestMiB = budget.mib(requests.memory);
              local authoredLimits = if std.objectHas(authored, 'limits') && authored.limits != null then authored.limits else {};
              local ruleMiB = if node then budget.limitFor(requestMiB)
                              else if rk == 'nginx' then std.ceil(plan.edge.limitMiB / plan.edge.memoryRequestMiB * requestMiB)
                              else if rk == 'vault' then std.max(plan.memoryRule.vaultLimitMiB, requestMiB)
                              else if rk == 'unseal' then std.max(plan.memoryRule.unsealLimitMiB, requestMiB)
                              else if rk == 'postgres' then std.ceil(plan.memoryRule.postgresLimitFactor * requestMiB)
                              else null;
              local memoryLimit = if std.objectHas(authoredLimits, 'memory') then authoredLimits.memory
                                  else if optOut || ruleMiB == null then null else budget.quantity(ruleMiB);
              assert memoryLimit == null || budget.mib(memoryLimit) >= requestMiB :
                'resources.' + rk + '.limits.memory ' + memoryLimit + ' is below its memory request ' + requests.memory + ' (a limit must be at least the request)';
              local limits = authoredLimits + (if memoryLimit == null then {} else { memory: memoryLimit });
              x + { resources: { requests: requests } + (if std.length(std.objectFields(limits)) > 0 then { limits: limits } else {}) } +
              (if node then { command: heapCommand(x.command, if memoryLimit != null then budget.mib(memoryLimit) else ruleMiB) } else {});
          local containers(key) = [shape(x, key) for x in spec[key]];
          // placementByWorkload is keyed by role: the sliced StatefulSets are named evaluator-k<K>, realtime-k<K>.
          local placeKey = if v.kind == 'StatefulSet' && std.member(['evaluator', 'realtime'], std.get(v.metadata.labels, 'app.kubernetes.io/component', '')) then v.metadata.labels['app.kubernetes.io/component'] else name;
          local placement = if name == 'postgres' && c.postgresNode != null then $.postgresPlacement(c)
            else c.placement + (if std.objectHas(c.placementByWorkload, placeKey) then c.placementByWorkload[placeKey] else {});
          local templatePatch = { spec+: {
            template+: { metadata+: { labels+: ownership, annotations+: identity }, spec+: placement + {
              imagePullSecrets: c.imagePullSecrets,
              containers: containers('containers'),
              [if std.objectHas(spec,'initContainers') then 'initContainers']: containers('initContainers'),
              // Without dynamic storage the lab client keeps its results on a named claim when one is
              // given, else on the Pod's disk-backed emptyDir.
              volumes: [if name == 'provision' && x.name == 'state' && c.storage.mode != 'dynamic' then stateVolume('provisionState','state')
                        else if name == 'primer' && x.name == 'client-state' && c.storage.mode != 'dynamic' then
                          (if std.objectHas(c.storage.claims, 'primerResults') then { name: x.name, persistentVolumeClaim: { claimName: c.storage.claims.primerResults } } else { name: x.name, emptyDir: {} })
                        else x for x in spec.volumes] +
                (if c.storage.mode != 'dynamic' && std.member(['postgres','vault'],name) then [stateVolume(name,'data')] else []),
            } },
          } };
          if v.kind == 'CronJob' then { spec+: { jobTemplate+: templatePatch } } else templatePatch
        else {})
      else { [k]: decorate(v[k]) for k in std.objectFields(v) if !(std.member(['state', 'results'], k) && std.objectHas(v,'job') && c.storage.mode != 'dynamic') };
    local resources = decorate(raw);
    // The budget counts a CronJob as the Job it creates (the Forbid policy keeps one Pod at a time).
    local jobShaped(w) = if w.kind == 'CronJob' then w + { kind: 'Job', spec: w.spec.jobTemplate.spec } else w;
    local workloads = [jobShaped(w) for w in collect(resources) if std.member(['Deployment','StatefulSet','Job','CronJob'], w.kind)];
    local rendered = resources + { budget: (import 'namespace-budget.libsonnet')(workloads, c.namespace, c.runId, (import 'connection-budget.libsonnet').plan(c).kChangeCeiling) };
    rendered + {
      inventory:: original.inventory + {
        schemaVersion: 1,
        namespace: c.namespace,
        runId: c.runId,
        bindingIdentity: c.bindingIdentity,
        imageDeployCommit: if c.imageDeployCommit == null then c.sourceCommit else c.imageDeployCommit,
        images: c.images,
        [if (import 'lab-metrics.libsonnet').enabled(c) then 'labMetrics']: { enabled: true, images: (import 'lab-metrics.libsonnet').settings(c).images },
        profile: c.profile,
        postgresDataChecksums: $.postgresDataChecksums(c),
        storageKeysNamespace: c.storageKeysNamespace,
        apiReplicas: c.apiReplicas,
        inputTransport: c.inputTransport,
        [if (import 'edge-configuration.libsonnet').selected(c.edge) then 'edgeConfiguration']: (import 'edge-configuration.libsonnet').record(c.edge),
        resourceAccounting: c.resourceAccounting,
        storage: c.storage,
        qualification: { application: 'INHERITED_SEPARATELY', cluster: 'UNMEASURED', capacity: 'UNMEASURED', persistence: 'UNMEASURED' },
        documents: {
          api: ['ns_api_pg','ns_readiness_pg','ns_api_root_writer_pg','ns_alarm_pg','ns_display_pg','ns_lifetime_pg'],
          realtime: ['ns_realtime_pg','ns_display_pg','ns_lifetime_pg'],
          evaluator: ['ns_evaluator_pg','ns_outbox_pg','ns_suppression_pg','ns_activity_pg','ns_display_pg','ns_lifetime_pg'],
          'tenant-admin': ['ns_owner_writer_pg','ns_owner_reader_pg','ns_owner_credentials_pg','ns_owner_settings_pg','ns_lifetime_pg','vault-token'],
          admin: ['ns_provisioner_pg','ns_ownership_pg','ns_connector_sources_pg','ns_management_sessions_pg','ns_migration_pg','vault-token'],
          ui: ['env.json','config.json'], primer: ['config.json'],
          'devicestatus-seal': ['ns_devicestatus_seal_uri','ns_devicestatus_seal_owner_uri'],
        } + (if (import 'vcpool.libsonnet').enabled(c) then { vcpool: ['ns_vcpool_secrets_pg','ns_vcpool_activity_pg','ns_vcpool_definitions_pg','vcpool-token'] } else {}),
        [if (import 'vcpool.libsonnet').enabled(c) then 'vcpool']: (import 'vcpool.libsonnet').settings(c),
        ownership: { namespace: c.namespace, label: { 'nightscout.org/run-id': c.runId }, clusterScoped: [{ kind: 'ClusterRoleBinding', name: c.namespace + '-vault-tokenreview' }] },
        services: { [v.metadata.name]: { selector: v.spec.selector, type: if std.objectHas(v.spec,'type') then v.spec.type else 'ClusterIP', ports: if std.objectHas(v.spec,'ports') then v.spec.ports else [] } for v in [v for v in collect(rendered) if v.kind == 'Service'] },
        configMaps: ['vault-config','vault-agent-config','edge-nginx','provision-scripts'],
        imagePullSecrets: c.imagePullSecrets,
        placement: c.placement,
        placementByWorkload: c.placementByWorkload,
        [if c.postgresSizing != null then 'postgresSizing']: { tier: c.postgresSizing, nodeSize: $.postgresSizing(c).nodeSize,
          claim: $.postgresSizing(c).claim, settings: $.postgresSizing(c).settings, appNodeSize: $.postgresSizing(c).appNodeSize },
        [if c.postgresNode != null then 'postgresNode']: c.postgresNode,
        seed: { script: 'scripts/secrets.sh seed', environment: { [if c.slices.evaluator > 1 then 'NS_EVALUATOR_WORKERS']: std.toString(c.slices.evaluator), NS_INPUT_TRANSPORT: c.inputTransport,
                                                                 [if (import 'vcpool.libsonnet').enabled(c) then 'NS_VCPOOL']: '1' },
          credentials: ['ns-credentials-postgres', 'ns-credentials-vault', 'ns-credentials-seal', 'ns-credentials-migration'] + (if (import 'vcpool.libsonnet').enabled(c) then ['ns-credentials-vcpool'] else []), mountedBy: ['provision'],
          // One object; a fixture restore re-creates it with the seed run's other Secrets.
          signing: { secret: 'ns-signing-secret', mountedBy: ['api', 'admin', 'tenant-admin'] } },
        results: { primer: { claim: if c.storage.mode == 'existing-claim' then std.get(c.storage.claims, 'primerResults', null) else if c.storage.mode == 'dynamic' then 'primer-results' else null, file: 'tenants.json' } },
        order: ['seed role Secrets', 'apply', 'run optional lab client; its private results stay on its claim', 'observe correctness', 'delete only owned namespace and tokenreview binding'],
        workloads: {
          [v.metadata.name]: (
            local tpl = if v.kind == 'CronJob' then v.spec.jobTemplate.spec.template else v.spec.template;
            {
              kind: v.kind, replicas: if std.member(['Job', 'CronJob'], v.kind) then 1 else v.spec.replicas,
              [if v.kind == 'CronJob' then 'schedule']: v.spec.schedule,
              component: tpl.metadata.labels['app.kubernetes.io/component'],
              containers: [{ name: x.name, image: x.image, resources: x.resources, command: if std.objectHas(x,'command') then x.command else if std.objectHas(x,'args') then x.args else [],
                init: !std.member([z.name for z in tpl.spec.containers],x.name) } for x in
                  tpl.spec.containers + (if std.objectHas(tpl.spec,'initContainers') then tpl.spec.initContainers else [])],
              secrets: [x.secret.secretName for x in tpl.spec.volumes if std.objectHas(x,'secret')] +
                       [e.valueFrom.secretKeyRef.name for x in tpl.spec.containers for e in std.get(x, 'env', []) if std.objectHas(e, 'valueFrom') && std.objectHas(e.valueFrom, 'secretKeyRef')],
            })
          for v in [v for v in collect(rendered) if std.member(['Deployment', 'StatefulSet', 'Job', 'CronJob'], v.kind)]
        },
      },
    },
}
