// Per-role placement of the role processes (decisions k1-per-role-deployments and
// statefulset-ordinal-scaling). api is a Deployment with the default RollingUpdate strategy,
// apiReplicas (two or more) replicas and a PodDisruptionBudget (decision api-rolling-update);
// evaluator and realtime also carry a PodDisruptionBudget (maxUnavailable 1) and a default
// hostname topology spread (maxSkew 1, ScheduleAnyway) (C5(6), maintainer 2026-12-02);
// tenant-admin is a one-replica Recreate Deployment.
// evaluator and realtime are StatefulSets: a Pod's slice is its ordinal (the pod-index label,
// through the downward API) and K is NS_SLICE_COUNT, rendered from the same value that sets the
// replica count (c.slices.<role>). The set is named for its K (evaluator-k<K>, realtime-k<K>) and a
// K change is one apply that creates the new set; `tk prune` removes the old one (README, "Changing K").
// While both exist the new Pods wait unready at owner open (core) and the old set keeps serving.
// The evaluator reads its ordinal from its hostname (Pod evaluator-k<K>-<i>) and K from
// NS_EVALUATOR_SLICES. Its governing Service `evaluator` is headless and spans both sets, so
// evaluator i is evaluator-k<K>-<i>.evaluator; at K=1 `evaluator` resolves to the one Pod.
{
  ports:: { api: 19001, evaluator: 19002, realtime: 19003, 'tenant-admin': 19004 },
  // Evaluator and realtime K follow the inputs (C5(6), 2026-12-04); the one upper bound is core's slice limit
  // (lib/pool-membership/slice.js MAX_MEMBERS: an owner marker packs the rule id x 1024 + K into one oid), above which
  // every sliced Pod refuses to boot. At this K under a 63-character namespace the K-sized environment values (the
  // route map, the realtime peer list) stay inside Linux's 128 KiB per-string limit (check/k-follows-render.test.js).
  sliceLimit:: 1024,
  // The routing proxy that sends a tenant's realtime connections to its owning Pod
  // (compose static-ownership.js, conformance-tested against core slice.js). Realtime K>1 only.
  socketEdgePort:: 1343,
  // api preStop sleep: covers endpoint removal from the Service (kube-proxy) before SIGTERM. The Pod's
  // grace must hold it plus core's shutdown bound (lib/cli/commands/multitenant.js SHUTDOWN_BOUND_MS, 10 s).
  apiPreStopSeconds:: 5,
  coreShutdownBoundSeconds:: 10,
  // Pacing of evaluator and realtime rolling updates (StatefulSet minReadySeconds). A constant, not a
  // binding input; the round-5 restart segment (K5) reports whether first loads still overlap.
  sliceMinReadySeconds:: 15,
  ordinal:: ['realtime', 'evaluator'],
  render(raw, c)::
    local lab = import 'lab-metrics.libsonnet';
    local vc = import 'vcpool.libsonnet';
    local seal = import 'seal.libsonnet';
    assert vc.check(c);
    local plan = (import 'connection-budget.libsonnet').plan(c);
    local roles = std.objectFields($.ports);
    assert c.inputTransport == 'writer-driven' : 'inputTransport must be writer-driven';
    assert c.terminationGraceSeconds > $.apiPreStopSeconds + $.coreShutdownBoundSeconds : 'terminationGraceSeconds must exceed the api preStop sleep plus the core shutdown bound (' + ($.apiPreStopSeconds + $.coreShutdownBoundSeconds) + ' s)';
    assert std.isNumber(c.apiReplicas) && c.apiReplicas == std.floor(c.apiReplicas) && c.apiReplicas >= 2 && c.apiReplicas <= 16 : 'apiReplicas must be an integer 2..16 (api-rolling-update)';
    local k = c.slices.realtime;
    local e = c.slices.evaluator;
    assert std.length([r for r in std.objectFields(c.roleEnv) if !std.member(std.objectFields($.ports), r)]) == 0 : 'roleEnv names an unknown role';
    // The Compose private role environment refuses these names (service-environment.js); so does this
    // binding. The V8 heap ceiling of every long-running Node role is a node flag in its command, added by `new` (connection-budget.libsonnet).
    local refusedEnv = ['NODE_OPTIONS', 'NODE_PATH', 'PATH', 'LD_PRELOAD', 'NS_ENV_FILE'];
    assert std.length([r for r in std.objectFields(c.roleEnv) if std.length([y for y in c.roleEnv[r] if std.member(refusedEnv, y.name)]) > 0]) == 0 : 'roleEnv may not set NODE_OPTIONS, NODE_PATH, PATH, LD_PRELOAD or NS_ENV_FILE';
    assert std.isNumber(e) && e == std.floor(e) && e >= 1 && e <= $.sliceLimit : 'slices.evaluator must be an integer 1..' + $.sliceLimit + " (core's slice limit)";
    assert std.isNumber(k) && k == std.floor(k) && k >= 1 && k <= $.sliceLimit : 'slices.realtime must be an integer 1..' + $.sliceLimit + " (core's slice limit)";
    local label(role) = { 'app.kubernetes.io/name': 'nightscout', 'app.kubernetes.io/part-of': 'nightscout-multitenant', 'app.kubernetes.io/component': role };
    local meta(name, role) = { name: name, namespace: c.namespace, labels: label(role) };
    // A K change is one apply that creates the new set and prunes the old (maintainer ruling 2026-12-02,
    // K-CHANGE-A1): an evaluator or realtime StatefulSet is named for its K (evaluator-k<K>) and carries
    // the slices label, so the old and the new set are different objects whose Pods never share a
    // selector. Services, NetworkPolicies and the spread select by component only and span both sets.
    local setName(role) = role + '-k' + (if role == 'realtime' then k else e);
    local sliceLabel(role) = label(role) + { 'nightscout.org/slices': std.toString(if role == 'realtime' then k else e) };
    local source = raw.roleTemplate.spec;
    // Pod DNS names under the realtime governing (headless) Service.
    local realtimePod(i, port) = 'http://realtime-k' + k + '-' + i + '.realtime-peers.' + c.namespace + '.svc:' + port + '/';
    local targets(role) = [
      { name: 'NS_INPUT_TRANSPORT', value: c.inputTransport },
      { name: 'NS_REALTIME_SLICES', value: std.toString(k) },
      { name: 'NS_EVALUATOR_SLICE_URL', value: 'http://evaluator-k' + e + '-{i}.evaluator:19002/' },
      { name: 'NS_REALTIME_SLICE_URL', value: 'http://realtime-k' + k + '-{i}.realtime-peers:19003/' },
    ] + (if role == 'evaluator' then [] else [{ name: 'NS_EVALUATOR_SLICES', value: std.toString(e) }]);
    local sliceEnv(role) =
      if role == 'realtime' then [
        { name: 'NS_SLICE_ORDINAL', valueFrom: { fieldRef: { fieldPath: "metadata.labels['apps.kubernetes.io/pod-index']" } } },
        { name: 'NS_SLICE_COUNT', value: std.toString(k) },
      ] else if role == 'evaluator' then (if k > 1 then [
        // The evaluator hints each realtime owner directly, in ordinal order.
        { name: 'NS_REALTIME_SLICE_PEERS', value: std.manifestJsonMinified([{ url: realtimePod(i, $.ports.realtime) } for i in std.range(0, k - 1)]) },
      ] else []) + [{ name: 'NS_EVALUATOR_SLICES', value: std.toString(e) }] else [];
    local spec(role) =
      // api and tenant-admin call Vault: each carries the Agent sidecar and reads its sink (nightscout.libsonnet).
      local agent = std.member(['api', 'tenant-admin'], role);
      local keep = ['secret-' + role, 'ns-ca', 'tmp'] +
                   (if agent then ['ns-vault', 'vault-token', 'vault-agent-config'] else []) +
                   (if std.member(['api', 'tenant-admin'], role) then ['ns-signing'] else []);
      local key = std.asciiUpper(std.strReplace(role, '-', '_'));
      local publicPorts = { api: '1337', realtime: '1339', 'tenant-admin': '1341' };
      local env = [
        { name: 'NS_SERVE_INTERNAL_HOST', value: '0.0.0.0' },
        { name: 'NS_SERVE_INTERNAL_PORT', value: std.toString($.ports[role]) },
      ] + [{ name: 'NS_' + std.asciiUpper(std.strReplace(peer, '-', '_')) + '_INTERNAL_URL',
             value: 'http://' + peer + '-internal:' + std.toString($.ports[peer]) + '/' } for peer in roles]
        + (if std.objectHas(publicPorts, role) then [
              { name: key + '_HOSTNAME', value: '0.0.0.0' }, { name: key + '_PORT', value: publicPorts[role] },
           ] else [])
        + (if std.member(['api', 'tenant-admin'], role) then [{ name: 'NS_VAULT_ADDR', value: 'https://vault:8200' }] else [])
        + (if std.member(['api', 'realtime', 'tenant-admin'], role) then [{ name: 'TRUST_PROXY', value: (import 'edge-configuration.libsonnet').trustProxy(c.edge) }] else [])
        + (if agent then [raw.roleTemplate.agent.env] else [])
        // Deployment signing secret (decision deployment-signing-secret): the one Secret
        // ns-signing-secret, mounted into the roles that issue tokens.
        + (if std.member(['api', 'tenant-admin'], role) then [{ name: 'NS_SIGNING_SECRET_FILE', value: '/run/ns-signing/signing-secret' }] else []);
      source + {
        initContainers: if agent then [raw.roleTemplate.agent.sidecar(role)] else [],
        serviceAccountName: raw.roleTemplate.agent.account(if agent then role else 'api'),
        containers: [x + {
          env: x.env + env + targets(role) + sliceEnv(role) + [x for x in plan.env(role) if !std.member([y.name for y in (if std.objectHas(c.roleEnv, role) then c.roleEnv[role] else [])], x.name)] + lab.roleEnv(c) + (if std.objectHas(c.roleEnv, role) then c.roleEnv[role] else []),
          ports: x.ports + [{ name: 'int-role', containerPort: $.ports[role] }],
        } + {
          // Core health endpoints on the role's private listener (lib/server/serve/role-health.js).
          // Startup waits up to 5 s x 180 = 900 s for the listener to answer /healthz/live. It is not
          // /healthz/ready: a boot waits for PostgreSQL, up and not ready, for as long as the outage
          // lasts (core datastore-wait.js, ruling 2026-12-02 (2)), and a startup probe on readiness
          // would kill it at the budget and start crash-loop back-off. Readiness gates traffic;
          // the schema is installed once per deployment by the provision Job (bootstrap.js),
          // never on a probe (core C6(1)).
          startupProbe: { httpGet: { path: '/healthz/live', port: 'int-role' }, periodSeconds: 5, timeoutSeconds: 3, failureThreshold: 180 },
          readinessProbe: { httpGet: { path: '/healthz/ready', port: 'int-role' }, periodSeconds: 2, timeoutSeconds: 3, failureThreshold: 30 },
          // Process liveness only: /healthz/live answers while the datastore is down; a role that
          // cannot recover the datastore within its bound exits on its own (datastore-loss-recover-in-place).
          livenessProbe: { httpGet: { path: '/healthz/live', port: 'int-role' }, periodSeconds: 10, timeoutSeconds: 5, failureThreshold: 6 },
          volumeMounts: [v for v in x.volumeMounts if std.member(keep, v.name)],
        } + (if role == 'api' then {
          // Rolling restart (RS, maintainer 2026-11-30): the terminating api Pod keeps serving while its
          // endpoint leaves the Service, then gets SIGTERM and drains its requests in flight (core).
          lifecycle: { preStop: { sleep: { seconds: $.apiPreStopSeconds } } },
        } else {}) for x in source.containers if x.name == role],
        volumes: [v for v in source.volumes if std.member(keep, v.name)],
      };
    local service(name, role, ports, early=false) = {
      apiVersion: 'v1', kind: 'Service', metadata: meta(name, role),
      spec: { type: 'ClusterIP', selector: label(role), ports: ports } +
            (if early then { publishNotReadyAddresses: true } else {}),
    };
    local policy(name, role, callers, ports) = {
      apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata: meta(name, 'network'),
      spec: { podSelector: { matchLabels: label(role) }, policyTypes: ['Ingress'], ingress: [{
        from: [{ podSelector: { matchLabels: { 'app.kubernetes.io/component': caller } } } for caller in callers],
        ports: [{ protocol: 'TCP', port: port } for port in ports],
      }] },
    };
    local workload(role) =
      if std.member($.ordinal, role) then {
        apiVersion: 'apps/v1', kind: 'StatefulSet', metadata: meta(setName(role), role) + { labels: sliceLabel(role) },
        spec: {
          replicas: if role == 'realtime' then k else e,
          // The evaluator's intake Service governs its Pods (evaluator-<i>.evaluator).
          serviceName: if role == 'evaluator' then 'evaluator' else role + '-peers',
          // Slices carry no start order; Pods start and stop independently.
          podManagementPolicy: 'Parallel',
          updateStrategy: { type: 'RollingUpdate' },
          // A rolling update waits this long after a replaced Pod is ready before the next, so the
          // restarted slices' first loads do not overlap (D6 H12b, maintainer 2026-11-30).
          minReadySeconds: $.sliceMinReadySeconds,
          selector: { matchLabels: sliceLabel(role) },
          // Default spread of the slices across nodes (C5(6), maintainer 2026-12-02): losing one node
          // takes only that node's share. ScheduleAnyway evens counts but still lets several slices
          // share a node (density stays C5(3)'s). The spread selects its own set (component + slices label), so
          // the set a K change creates spreads on its own and does not count the old set (K-CHANGE-A1 drill:
          // selecting by component put both new Pods on one node). An authored placement's topologySpreadConstraints
          // (placement / placementByWorkload) replaces it.
          template: { metadata: { labels: sliceLabel(role) }, spec: spec(role) + {
            topologySpreadConstraints: [{ maxSkew: 1, topologyKey: 'kubernetes.io/hostname', whenUnsatisfiable: 'ScheduleAnyway',
              labelSelector: { matchLabels: sliceLabel(role) } }],
          } },
        },
      } else {
        apiVersion: 'apps/v1', kind: 'Deployment', metadata: meta(role, role),
        // api: RollingUpdate that never takes a serving replica away before its replacement is ready
        // (maxUnavailable 0, default surge), with the preStop sleep above (C5); tenant-admin keeps one
        // Recreate replica.
        spec: { replicas: if role == 'api' then c.apiReplicas else 1,
          strategy: if role == 'api' then { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: 0 } } else { type: 'Recreate' },
          selector: { matchLabels: label(role) },
          template: { metadata: { labels: label(role) }, spec: spec(role) } },
      };
    local routed = k > 1;
    { [key]: raw[key] for key in std.objectFields(raw) if key != 'networkPolicies' } + {
      postgres: lab.postgres(raw.postgres, c),
      [if lab.enabled(c) then 'labMetrics']: lab.render(c, c.namespace, label),
      // vcpool (vcpool.libsonnet): off renders nothing and leaves provision and the policies unchanged.
      [if vc.enabled(c) then 'vcpool']: vc.render(c, raw, meta, label, service, policy, lab.roleEnv(c)),
      // The device-status seal job (seal.libsonnet) is always rendered; its credentials are mounted by the provision Job.
      provision: raw.provision + { job: seal.provision(vc.provision(raw.provision.job, c)) },
      devicestatusSeal: seal.render(c, raw, meta, label),
      // The api's service account and every other Agent role's (admin, tenant-admin, vcpool when on),
      // and the Agent configuration with one file per role.
      roleAuth: { serviceAccount: raw.roleTemplate.serviceAccount, agentConfig: raw.roleTemplate.agentConfig } +
                { ['serviceAccount-' + role]: raw.roleTemplate.roleServiceAccounts[role] for role in std.objectFields(raw.roleTemplate.roleServiceAccounts) },
      components: {
        [role]: {
          [if std.member($.ordinal, role) then 'statefulset' else 'deployment']: workload(role),
          // api-rolling-update: at most one api Pod down for a voluntary disruption (a node drain).
          // The evaluator and realtime slices likewise (C5(6), maintainer 2026-12-02): a drain takes
          // their slices down one at a time.
          // A sliced role's budget is per set (named and selected by K): the old set's budget goes with it at prune.
          [if role == 'api' || std.member($.ordinal, role) then 'disruptionBudget']: {
            apiVersion: 'policy/v1', kind: 'PodDisruptionBudget',
            metadata: if role == 'api' then meta(role, role) else meta(setName(role), role) + { labels: sliceLabel(role) },
            spec: { maxUnavailable: 1, selector: { matchLabels: if role == 'api' then label(role) else sliceLabel(role) } },
          },
          internal: service(role + '-internal', role, [{ name: 'internal', port: $.ports[role], targetPort: 'int-role' }], true),
        } + (if role == 'realtime' then {
          peers: {
            apiVersion: 'v1', kind: 'Service', metadata: meta(role + '-peers', role),
            spec: { clusterIP: 'None', publishNotReadyAddresses: true, selector: label(role) },
          },
        } else {}) + (if std.member(['api', 'realtime'], role) then {
          public: service(role, role, [{ name: 'http', port: if role == 'api' then 1337 else 1339, targetPort: 'http-' + role }]),
        } else if role == 'evaluator' then {
          // Headless: an evaluator is addressed per Pod, never load-balanced across slices.
          intake: service('evaluator', role, [{ name: 'internal', port: $.ports.evaluator, targetPort: 'int-role' }], true) + { spec+: { clusterIP: 'None' } },
        } else {}) for role in roles
      },
      [if routed then 'socketEdge']: {
        // Compose: socket-edge extends ui (same documents and registry reader, another command).
        local ui = raw.ui.deployment,
        local upstreams = [realtimePod(i, 1339) for i in std.range(0, k - 1)],
        // Replicas: socketEdge.replicas, or min(realtime K, 16) when null (one edge process per realtime
        // slice, at most the 16 the stated count allows, so a tier K above 16 renders without an authored count). socket-edge keeps no per-connection state that pins a client: the route is
        // sha256-range-v1 of the tenant over the static map, identical in every replica; the
        // engine.io session lives in the owning realtime Pod; a polling request or an upgrade may
        // reach any replica through the Service. The strategy stays ui's Recreate (the binding's
        // invariant for every Deployment, check/invariants.js).
        local requested = std.get(std.get(c, 'socketEdge', {}), 'replicas', null),
        local replicas = if requested == null then std.min(k, 16) else requested,
        assert std.isNumber(replicas) && replicas == std.floor(replicas) && replicas >= 1 && replicas <= 16 : 'socketEdge.replicas must be null or an integer 1..16',
        deployment: ui + {
          metadata: meta('socket-edge', 'socket-edge'),
          spec+: { replicas: replicas, selector: { matchLabels: label('socket-edge') }, template+: {
            metadata: { labels: label('socket-edge') },
            spec+: { containers: [x + {
              command: ['node', '-r', './deploy/multitenant/load-env.js', 'deploy/multitenant/socket-edge.js'],
              env+: [
                { name: 'NS_REALTIME_STATIC_COUNT', value: std.toString(k) },
                { name: 'NS_REALTIME_STATIC_ROUTE_MAP', value: std.manifestJsonMinified({ version: 1, rule: 'sha256-range-v1', count: k, upstreams: upstreams }) },
              ],
              ports: [{ name: 'http-socket', containerPort: $.socketEdgePort }],
              readinessProbe: { httpGet: { path: '/healthz', port: 'http-socket' }, periodSeconds: 2, timeoutSeconds: 2, failureThreshold: 30 },
            } for x in ui.spec.template.spec.containers] },
          } },
        },
        service: service('socket-edge', 'socket-edge', [{ name: 'http', port: $.socketEdgePort, targetPort: 'http-socket' }]),
      },
      [if routed then 'edge']: raw.edge + {
        config+: { data: { 'nginx.conf': std.strReplace(raw.edge.config.data['nginx.conf'], 'upstream realtime { server realtime:1339; }', 'upstream realtime { server socket-edge:' + $.socketEdgePort + '; }') } },
      },
      networkPolicies: {
        [key]: raw.networkPolicies[key] for key in std.objectFields(raw.networkPolicies)
        if !std.member(['postgresFromApp', 'vaultFromApp'], key)
      } + {
        // Private role contracts; no public/edge Pod reaches these ports.
        [role + '-internal']: policy(role + '-internal', role, roles + ['operator'] + lab.callers(c), [$.ports[role]]) for role in roles
      } + lab.policies(c, policy) + {
        apiPublic: policy('api-public', 'api', ['edge', 'operator'] + vc.callers(c), [1337]),
        realtimePublic: policy('realtime-public', 'realtime', ['edge', 'operator'] + (if routed then ['socket-edge'] else []), [1339]),
        postgresFromApp: policy('postgres-from-app', 'postgres', roles + ['admin', 'ui', 'provision', seal.component] + (if routed then ['socket-edge'] else []) + vc.callers(c), [5432]),
        vaultFromApp: policy('vault-from-app', 'vault', ['api', 'tenant-admin', 'admin', 'provision', 'vault'] + vc.callers(c), [8200]),
      } + (if routed then {
        socketEdgeFromEdge: policy('socket-edge-from-edge', 'socket-edge', ['edge'], [$.socketEdgePort]),
      } else {}),
    },
}
