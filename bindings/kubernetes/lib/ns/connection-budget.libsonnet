// PostgreSQL connection budget and planned memory (decisions pg-connection-budget,
// pg-connection-pooler-allowed, stateful-evaluator-resident-window, requests-typical-scheduler-decides).
//
//   budget          = Σ over pods (pool max per role) + transient + superuser + clinical reserve
//   max_connections = budget (never below the PostgreSQL 140/40 default); a tier with `slices` uses the
//                     budget at kChangeCeilingFactor x its K per role, so a K change does not restart
//                     PostgreSQL; or an explicit
//                     postgresMaxConnections that must hold the budget (an over-budget pool set refuses)
//   postgres memory request = typical + perConnectionMiB × (max_connections − 140) + /dev/shm
//                     (/dev/shm = postgresShmMiB + max(1, max_parallel_maintenance_workers) x
//                     maintenance_work_mem when the settings name maintenance_work_mem)
//                     (the memory-backed /dev/shm volume is charged to the Pod)
//   evaluator memory request = baseMiB + perResidentMiB × residentMax,
//                     NS_EVALUATOR_RESIDENT_MAX = residentMax
//   memory limit and V8 heap, every long-running Node role (DAY2-RESILIENCE, 2026-12-06; the SOAK s6 incident ran an
//                     evaluator at 1.66 GiB against a 768 Mi request, no limit and a heap cap above the node's
//                     allocatable, so the node went NotReady): limit = ceil(memoryLimitFactor x request), heap
//                     ceiling = floor(heapShareOfLimit x limit), passed as the node flag --max-old-space-size (MiB)
//                     in the role's command (nightscout.libsonnet `new`). The heap derives from the limit, never from
//                     the node: a role over its limit is restarted alone. An authored limit replaces the factor and the
//                     heap follows it; an authored limit below the request refuses. The limit exceeds every measured
//                     maximum at the request of the same tier (HANDOFF-DAY2-RESILIENCE A.4, A.5).
//   realtime memory request = the tier's roleRequests.realtime.memory, else baseMiB + perBusiestMiB x the busiest slice
//                     (mean + busiestZ sd of tenantCount / K), rounded up to roundMiB: the line the tier requests were fitted to
//                     (1k..10k) and soak s6's measured 1,080 MiB (1,100 requested).
//                     RT-GC-DENSITY (measured n = 1, 2026-12-03: at 900 watched per slice the default ceiling put realtime
//                     at ELU 0.98 and frame p95 91 s) used a higher ceiling; tiers now run about 240-300 per slice. The
//                     realtime heap is 0.75 x its limit; the requalification watches ELU and GC under it.
//   edge (nginx) request = ceil(baseMiB + perTenantMiB x tenantCount), limit 2 x request (a line through the two
//                     measured points 3k 272 and 10k 720 MiB, n = 1 each).
//   api memory request = requestMiB on every api Pod, whatever the roster (DEPLOY-READINESS, 2026-12-15): core
//                     X-1 (STATELESS-API-PORTS) removed the per-tenant api cache, so no api state grows with
//                     tenants; the request is the typical working set measured at 3k.
//   residentMax     = min(tenantCount, ceil(mean + z × sqrt(mean × (1 − 1/K)))), mean = tenantCount / K,
//                     z = residentHeadroomZ (default 4.5). Ownership is sha256-range-v1 over tenant ids
//                     unknown at render time, so the busiest slice is Binomial(tenantCount, 1/K) above the
//                     mean (smoke: 53 of 50 at K=2, 30 of 25 at K=4). Chance any slice exceeds z=4.5:
//                     <= 8e-5 for K <= 8, tenantCount >= 100 (exact binomial tail); at 10,000 tenants
//                     9.0e-5 for K=20 and 1.9e-4 for K=32 (union bound over slices). Over the limit the
//                     runtime evicts and reloads (evaluator-runtime.js trimResidents); it does not refuse.
//
// Per-process pools, read at core 80972e7ae (labels: read-derived; the harness reads connections
// in use back against these terms). Every pool is per process, never per tenant; `max` is a
// ceiling (node-pg opens on demand and closes idle clients after 10 s).
//   api:          data NS_POOL_API_MAX (preview-api.js:70) + display settings NS_POOL_API_MAX
//                 (effective-postgres.js:55) + secrets 4 (secrets/postgres.js:43) + registry 2
//                 (registry-tenants.js:39) + socket alarm 4 (realtime/private-api.js:106)
//                 + operation NS_POOL_OPERATION_MAX (serve/index.js:143)
//   realtime:     data NS_POOL_REALTIME_MAX (preview-realtime.js:114) + read 2 (postgres-connection.js:95,
//                 NS_POOL_READ_MAX not honoured) + registry 2 (registry-tenant-set.js:118) + owner 1
//                 (preview-realtime.js:122) + operation
//   evaluator:    data NS_POOL_EVALUATOR_MAX (evaluator-preview.js:155) + read NS_POOL_READ_MAX
//                 + registry 2 (evaluator-preview.js:120, demand mode) + outbox 2 + suppression 2
//                 (deployment-settings.js:193-194) + operation
//   ui:           registry 2 (serve/ui-registry.js:66) + tenant settings reader 2 (serve/ui-registry.js:81,
//                 pool max 2 honoured at tenant-settings/effective-postgres.js:37); one Pod; read at core a3a130d11
//                 (official/claude/cut-pr-mt-20261217), BF-262; fixed literals
//   socket-edge:  registry 2 only (serve/ui-registry.js:66; socket-edge.js:183 opens it without `display`); one Pod
//                 per replica (socketEdge.replicas, else min(realtime K, 16), none when realtime K is 1)
//   tenant-admin: 40 with every owner option (owner-preview.js), operation pool included; fixed literals
//   admin:        15 (ownership 4, registry 1, sessions 4, provisioning 4, connector sources 2); fixed
//   vcpool:       10 when enabled (secrets 4 secrets/postgres.js:44, activity 2 tenant-activity/postgres.js:61,
//                 registry view 2 tenant-connector/registry-view.js:18, definitions 2 postgres-sources.js:59); fixed
//   transient:    single Clients for health and readiness, about 3 at once per serving Pod (role-health.js:43,
//                 role-readiness.js:37); not ui or socket-edge, whose /healthz answers without a database client
//                 (ui.js:54)
{
  defaults:: {
    pools: { api: 4, realtime: 4, evaluator: 8, operation: 8, read: 2 },
    // Fixed per-process pools (source literals at core 80972e7ae).
    fixed: { api: 10, realtime: 5, evaluator: 6, 'tenant-admin': 40, admin: 15, ui: 4, 'socket-edge': 2 },
    // Roles whose Pods hold no transient health or readiness client.
    noTransient: ['ui', 'socket-edge'],
    transientPerPod: 3,
    superuserReserved: 3,
    clinicalReserved: 40,
    postgresDefault: 140,
    // Read-derived: private memory of an idle backend; refit from a run.
    postgresPerConnectionMiB: 2,
    // The memory-backed /dev/shm volume (dynamic shared memory) is charged to the Pod's memory, so the
    // request includes all of it. postgresShmMiB is the part for parallel query and hash joins. When the
    // effective PostgreSQL settings name maintenance_work_mem (every sizing tier does), the volume adds max(1, max_parallel_maintenance_workers) x maintenance_work_mem:
    // an upper bound for parallel maintenance, one maintenance_work_mem segment per worker (read-derived;
    // PostgreSQL's default of 2 workers applies when the settings do not name the worker count).
    // Measured 2026-11-23 (lane L): the 10k tier's VACUUM (PARALLEL 4) failed on 1 GiB ("could not resize
    // shared memory segment ... to 1073779488 bytes: No space left on device").
    postgresShmMiB: 1024,
    postgresParallelMaintenanceWorkers: 2,
    // Typical use (requests-typical-scheduler-decides), refit 2026-11-29 (lane EV4 C3) from the K ladder:
    // least squares over 18 evaluator Pod rows on kind, core 38be3da67 (lib = 624dc5852, round 3; every
    // owned tenant resident; 3,000-tenant v2 fixture): KL 2 slices at 1,488/1,512 residents x 3 points x 2
    // runs, KL2 3 slices at 971..1,036 x 2 runs. Mean working set = 1,483 + 4.97 x residents MiB
    // (residual sd 40 MiB, largest 89; run-to-run spread base -3.4%, slope +0.7%). It does not subtract
    // round 4's C1 + C2(a) saving (0.67 MiB per resident of V8 heap, measured in process, not on the
    // ladder). Below about 400 residents the line overstates use: 200 residents on DOKS (KP2) used
    // 1,505..1,570 MiB against 2,477 planned.
    // heapHeadroom: the V8 heap ceiling sits at the largest measured growth of the working set over the
    // live heap (heap-used floor), 1.392 (range 1.263..1.392 over the same rows), at every resident
    // count: 1.392 x (253.5 + 4.4809 x residents) <= h x (1,483 + 4.97 x residents) for all residents
    // when h >= 1.392 x 4.4809 / 4.97 = 1.2541; rounded up to 1.26.
    evaluatorMemory: { baseMiB: 1483, perResidentMiB: 4.97 },
    // Limit and heap of every long-running Node role (DAY2-RESILIENCE, coordinator ruling 2026-12-06): limit = ceil(1.75 x request),
    // heap = floor(0.75 x limit) = 1.3125 x request. The old evaluator headroom (1.26, the largest measured growth of the working
    // set over the live heap, range 1.263..1.392 in the K ladder) sits below 1.3125 x the plan, whose request is above the
    // freeze core's measured use at 3k and 10k.
    memoryLimitFactor: 1.75,
    heapShareOfLimit: 0.75,
    // Realtime with no tier request: 400 + 5.7 x busiest slice (mean + 3 sd), rounded up to 100 MiB (soak s6: 1,100 for a measured 1,080).
    realtimeMemory: { baseMiB: 400, perBusiestMiB: 5.7, busiestZ: 3, roundMiB: 100 },
    // nginx edge: a line through two points (3k 272, 10k 720 MiB measured working set, n = 1 each); limit 2 x request.
    edgeMemory: { baseMiB: 80, perTenantMiB: 0.064, limitFactor: 2 },
    // PostgreSQL's working set includes reclaimable page cache and an OOM kill is a full outage: the limit stays well above the request.
    postgresLimitFactor: 1.25,
    // Vault and its unseal sidecar (A.5): measured vault 116 MiB at 10k.
    vaultLimitMiB: 256,
    unsealLimitMiB: 64,
    // api working set per Pod (requests-typical-scheduler-decides: the request is typical use). Measured on the paid
    // 3k runs of the candidate line after X-1 removed the api tenant cache (metrics-server working set, 2 Pods steady,
    // 4 across the rolling restart): 2026-12-10 relaunch (core efc6b883b) median 277, max 312 MiB over the restart
    // span; 2026-12-14 E2 run (core 79a96ca3a) steady median 254, max 270, restart median 272, max 314 MiB. 288 is
    // the larger median rounded up to 32 MiB; the limit (1.75 x, 504 MiB) is 1.6 x the largest sample. The same figure
    // for every tier: nothing in the api grows with tenants since X-1 (read-derived; 1k, 5k and 10k are not measured
    // on it). Replaces 245 + 0.148 MiB per tenant (06e0cb6, fitted when every Pod cached every tenant it met).
    // Not an input: refit from a run.
    apiMemory: { requestMiB: 288 },
    residentHeadroomZ: 4.5,
    // A tier with `slices` sizes max_connections for this multiple of its own K per role (K-CHANGE-A1): a
    // K change inside it does not restart PostgreSQL. The same multiple bounds the old set the namespace
    // quota allows during a K change.
    kChangeCeilingFactor: 2,
  },

  local integer(x) = std.isNumber(x) && x == std.floor(x),

  // c: the merged binding inputs.
  plan(c)::
    local d = $.defaults;
    local p = std.mergePatch(d.pools, std.get(c, 'pools', {}));
    assert std.length([r for r in std.objectFields(p) if !std.member(std.objectFields(d.pools), r)]) == 0 : 'pools names an unknown pool';
    assert std.length([r for r in std.objectFields(p) if !(integer(p[r]) && p[r] >= 1 && p[r] <= 1000)]) == 0 : 'pools: each pool max must be an integer 1..1000';
    assert p.evaluator >= 2 : 'pools.evaluator must be at least 2 (core refuses below 2)';
    local em = std.mergePatch(d.evaluatorMemory, std.get(c, 'evaluatorMemory', {}));
    assert std.isNumber(em.baseMiB) && em.baseMiB > 0 && std.isNumber(em.perResidentMiB) && em.perResidentMiB >= 0 : 'evaluatorMemory needs a positive baseMiB and a non-negative perResidentMiB';
    local perConn = std.get(c, 'postgresPerConnectionMiB', d.postgresPerConnectionMiB);
    assert std.isNumber(perConn) && perConn >= 0 : 'postgresPerConnectionMiB must be non-negative';
    // Effective maintenance_work_mem (tier settings, then explicit postgresSettings; nightscout.libsonnet
    // postgresSizing), in MiB; PostgreSQL units kB/MB/GB/TB, a bare integer is kB.
    local tierName = std.get(c, 'postgresSizing', null);
    local tiersAll = (import 'postgres-sizing.json').tiers;
    local tierSettings = if tierName == null then {} else std.get(tiersAll, tierName, { settings: {} }).settings;
    local effective = tierSettings + std.get(c, 'postgresSettings', {});
    local mwm = std.get(effective, 'maintenance_work_mem', null);
    local units = { kB: 1 / 1024, MB: 1, GB: 1024, TB: 1024 * 1024 };
    local mwmText = if mwm == null then null else std.toString(mwm);
    local mwmUnit = if mwmText == null then null else std.foldl(function(found, u) if found == null && std.endsWith(mwmText, u) then u else found, std.objectFields(units), null);
    local mwmDigits = if mwmText == null then null else if mwmUnit == null then mwmText else std.substr(mwmText, 0, std.length(mwmText) - std.length(mwmUnit));
    assert mwmDigits == null || (std.length(mwmDigits) > 0 && std.length([x for x in std.stringChars(mwmDigits) if !std.member(std.stringChars('0123456789'), x)]) == 0) :
      'maintenance_work_mem must be an integer with an optional PostgreSQL unit kB, MB, GB or TB (got ' + mwmText + ')';
    local workersText = std.toString(std.get(effective, 'max_parallel_maintenance_workers', d.postgresParallelMaintenanceWorkers));
    assert std.length(workersText) > 0 && std.length([x for x in std.stringChars(workersText) if !std.member(std.stringChars('0123456789'), x)]) == 0 :
      'max_parallel_maintenance_workers must be a non-negative integer (got ' + workersText + ')';
    local maintenanceWorkers = std.max(1, std.parseInt(workersText));
    local mwmMiB = if mwmDigits == null then 0 else std.ceil(std.parseInt(mwmDigits) * units[if mwmUnit == null then 'kB' else mwmUnit]);
    local shmMiB = d.postgresShmMiB + (if mwmDigits == null then 0 else maintenanceWorkers * mwmMiB);
    local api = c.apiReplicas, kr = c.slices.realtime, ke = c.slices.evaluator;
    local vc = import 'vcpool.libsonnet';
    local perPod = {
      api: 2 * p.api + d.fixed.api + p.operation,
      realtime: p.realtime + d.fixed.realtime + p.operation,
      evaluator: p.evaluator + p.read + d.fixed.evaluator + p.operation,
      'tenant-admin': d.fixed['tenant-admin'],
      admin: d.fixed.admin,
      ui: d.fixed.ui,
      'socket-edge': d.fixed['socket-edge'],
    } + (if vc.enabled(c) then { vcpool: vc.fixedPool } else {});
    // vcpool (vcpool.libsonnet): one Pod when enabled, fixed pools only; absent when off.
    // api rolls with the default 25% surge (api-rolling-update): its surge Pods hold their pools
    // beside the old ones while a rollout runs, so they are in the budget.
    // socket-edge (components.libsonnet socketEdge): present when realtime K > 1; its replicas are the authored count, else min(K, 16).
    local socketEdgeReplicas = std.get(std.get(c, 'socketEdge', {}), 'replicas', null);
    local socketEdgeAt(realtimeK) = if realtimeK > 1 then (if socketEdgeReplicas == null then std.min(realtimeK, 16) else socketEdgeReplicas) else 0;
    local podsAt(evaluatorK, realtimeK) = { api: api + std.ceil(api / 4), realtime: realtimeK, evaluator: evaluatorK, 'tenant-admin': 1, admin: 1, ui: 1, 'socket-edge': socketEdgeAt(realtimeK) } + (if vc.enabled(c) then { vcpool: vc.pods(c) } else {});
    // Steady budget at a given K pair: pool ceilings of every Pod, transient clients, superuser and clinical slots.
    local budgetAt(pods) =
      local pools = std.foldl(function(s, r) s + pods[r] * perPod[r], std.objectFields(pods), 0);
      local podCount = std.foldl(function(s, r) s + (if std.member(d.noTransient, r) then 0 else pods[r]), std.objectFields(pods), 0);
      { pools: pools, transient: d.transientPerPod * podCount, budget: pools + d.transientPerPod * podCount + d.superuserReserved + d.clinicalReserved };
    local pods = podsAt(ke, kr);
    local steady = budgetAt(pods);
    // K change (K-CHANGE-A1, drill 2026-12-02): `tk apply` creates the new set beside the old, `tk prune`
    // removes the old; both exist in between. A tier that carries `slices` (1k, 3k, 5k) sizes max_connections
    // for kChangeCeilingFactor x its own K per role, a constant of the tier: a K change inside the ceiling
    // leaves the PostgreSQL Pod template unchanged, so PostgreSQL does not restart. A K above the ceiling
    // refuses (raise it with postgresMaxConnections, which restarts PostgreSQL once; so does a tier change).
    // There is no separate overlap term. A waiting new Pod holds 3 connections (measured by the drill,
    // n = 1: S1 3 x 3, S2 2 x 3; the old overlap term budgeted 13; pools open on demand) and the ceiling is a pool maximum per Pod, never opened at once (the same drill: client
    // backends peak 121 against max_connections 425). Remaining corner, read-derived: old set at the
    // ceiling and a waiting new set of 3 per Pod, up to 3 x ceiling above the ceiling steady budget.
    local tierSlices = if std.isString(tierName) && std.objectHas(tiersAll, tierName) then std.get(tiersAll[tierName], 'slices', {}) else {};
    local tiered = std.objectHas(tierSlices, 'evaluator') && std.objectHas(tierSlices, 'realtime');
    // No per-role cap (C5(6), 2026-12-04: K follows the inputs): the 5k tier's realtime K 21 gets 42, the 10k tier's
    // K (the 5k -> 10k doubling inside one max_connections), and 10k's own ceiling is 2 x its K.
    local ceiling = if tiered then { evaluator: d.kChangeCeilingFactor * tierSlices.evaluator, realtime: d.kChangeCeilingFactor * tierSlices.realtime }
                    else { evaluator: d.kChangeCeilingFactor * ke, realtime: d.kChangeCeilingFactor * kr };
    local reference = if tiered then budgetAt(podsAt(ceiling.evaluator, ceiling.realtime)) else steady;
    local pools = steady.pools, transient = steady.transient, budget = steady.budget;
    local explicit = std.get(c, 'postgresMaxConnections', null);
    assert explicit == null || (integer(explicit) && explicit >= 44 && explicit <= 262143) :
      'postgresMaxConnections must be null or an integer from 44 to 262143 (PostgreSQL MAX_BACKENDS)';
    local maxConnections = if explicit == null then std.max(d.postgresDefault, reference.budget) else explicit;
    assert maxConnections >= budget :
      (if explicit == null then 'the ' + tierName + ' tier sizes max_connections ' + maxConnections + ' for K up to evaluator ' + ceiling.evaluator + ' and realtime ' + ceiling.realtime + ' (' + d.kChangeCeilingFactor + ' x the tier K); this render needs ' + budget + '; set postgresMaxConnections (a PostgreSQL restart) or lower K'
       else 'postgresMaxConnections ' + maxConnections + ' is below the connection budget ' + budget +
            ' (pools ' + pools + ' + transient ' + transient + ' + superuser ' + d.superuserReserved + ' + clinical reserve ' + d.clinicalReserved + ')');
    local z = std.get(c, 'residentHeadroomZ', d.residentHeadroomZ);
    assert std.isNumber(z) && z >= 0 && z <= 10 : 'residentHeadroomZ must be a number from 0 to 10';
    local mean = c.tenantCount / ke;
    local owned = std.ceil(mean);
    local residentMax = std.min(c.tenantCount, std.ceil(mean + z * std.sqrt(mean * (1 - 1 / ke))));
    local memoryRequestMiB = std.ceil(em.baseMiB + em.perResidentMiB * residentMax);
    local limitOf(requestMiB) = std.ceil(d.memoryLimitFactor * requestMiB);
    local heapOf(limitMiB) = std.floor(d.heapShareOfLimit * limitMiB);
    // Realtime planned memory request: the tier's per-slice request, else the busiest-slice line.
    local tierRoleRequests = if tierName == null then {} else std.get(std.get(tiersAll, tierName, {}), 'roleRequests', {});
    local rm = d.realtimeMemory;
    local meanRt = c.tenantCount / kr;
    local busiestRt = std.min(c.tenantCount, meanRt + rm.busiestZ * std.sqrt(meanRt * (1 - 1 / kr)));
    local realtimeLineMiB = std.ceil((rm.baseMiB + rm.perBusiestMiB * busiestRt) / rm.roundMiB) * rm.roundMiB;
    local realtimeRequestMiB = if std.objectHas(std.get(tierRoleRequests, 'realtime', {}), 'memory') then $.mib(tierRoleRequests.realtime.memory) else realtimeLineMiB;
    local edgeRequestMiB = std.ceil(d.edgeMemory.baseMiB + d.edgeMemory.perTenantMiB * c.tenantCount);
    local apiRequestMiB = d.apiMemory.requestMiB;
    {
      pools: p,
      perPod: perPod,
      pods: pods,
      poolConnections: pools,
      // K a K change may reach without raising max_connections (tier) and the most the namespace quota allows an old set.
      kChangeCeiling: ceiling,
      maxConnectionsReference: reference.budget,
      transient: transient,
      superuserReserved: d.superuserReserved,
      clinicalReserved: d.clinicalReserved,
      budget: budget,
      maxConnections: maxConnections,
      formula: 'sum(pods x pool max per role) + transientPerPod x pods + superuser + clinical reserve <= max_connections',
      postgresShmMiB: shmMiB,
      postgresShmFormula: 'postgresShmMiB + max(1, max_parallel_maintenance_workers) x maintenance_work_mem (when named)',
      postgresMemoryMiB: perConn * std.max(0, maxConnections - d.postgresDefault) + shmMiB,
      postgresPerConnectionMiB: perConn,
      evaluator: {
        ownedPerSlice: owned,
        residentMax: residentMax,
        residentHeadroomZ: z,
        baseMiB: em.baseMiB,
        perResidentMiB: em.perResidentMiB,
        memoryRequestMiB: memoryRequestMiB,
        limitMiB: limitOf(memoryRequestMiB),
        heapMiB: heapOf(limitOf(memoryRequestMiB)),
      },
      // Planned (unauthored) figures; the rendered limit and heap follow the effective request and any authored limit
      // (nightscout.libsonnet `new`, which applies limitMiB and heapMiB to every long-running Node role).
      realtime: {
        memoryRequestMiB: realtimeRequestMiB,
        limitMiB: limitOf(realtimeRequestMiB),
        heapMiB: heapOf(limitOf(realtimeRequestMiB)),
      },
      api: {
        tenants: c.tenantCount,
        rule: 'measured typical working set at 3k, the same for every roster (no per-tenant api state since X-1)',
        memoryRequestMiB: apiRequestMiB,
        limitMiB: limitOf(apiRequestMiB),
        heapMiB: heapOf(limitOf(apiRequestMiB)),
      },
      edge: { memoryRequestMiB: edgeRequestMiB, limitMiB: std.ceil(d.edgeMemory.limitFactor * edgeRequestMiB) },
      memoryRule: { limitFactor: d.memoryLimitFactor, heapShareOfLimit: d.heapShareOfLimit, postgresLimitFactor: d.postgresLimitFactor,
                    vaultLimitMiB: d.vaultLimitMiB, unsealLimitMiB: d.unsealLimitMiB },
      // Environment each role process receives (NS_POOL_<ROLE>_MAX; core pool-config.js).
      env(role)::
        [{ name: 'NS_POOL_OPERATION_MAX', value: std.toString(p.operation) }] +
        (if role == 'api' then [{ name: 'NS_POOL_API_MAX', value: std.toString(p.api) }]
         else if role == 'realtime' then [{ name: 'NS_POOL_REALTIME_MAX', value: std.toString(p.realtime) }]
         else if role == 'evaluator' then [
           { name: 'NS_POOL_EVALUATOR_MAX', value: std.toString(p.evaluator) },
           { name: 'NS_POOL_READ_MAX', value: std.toString(p.read) },
           { name: 'NS_EVALUATOR_RESIDENT_MAX', value: std.toString(residentMax) },
         ] else []),
    },

  // Quantity helpers: MiB numbers to a Kubernetes quantity, and a typical quantity to MiB.
  mib(q)::
    local s = std.toString(q);
    if std.endsWith(s, 'Gi') then std.parseInt(std.substr(s, 0, std.length(s) - 2)) * 1024
    else if std.endsWith(s, 'Mi') then std.parseInt(std.substr(s, 0, std.length(s) - 2))
    else error 'memory quantity must be Mi or Gi: ' + s,
  quantity(m):: std.toString(std.ceil(m)) + 'Mi',
  // The limit and heap of a request in MiB under the rule (defaults), for the render of an effective (authored) request.
  limitFor(requestMiB, factor=$.defaults.memoryLimitFactor):: std.ceil(factor * requestMiB),
  heapFor(limitMiB):: std.floor($.defaults.heapShareOfLimit * limitMiB),
}
