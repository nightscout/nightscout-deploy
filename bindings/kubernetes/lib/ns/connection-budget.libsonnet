// PostgreSQL connection budget and planned memory (decisions pg-connection-budget,
// pg-connection-pooler-allowed, stateful-evaluator-resident-window, requests-typical-scheduler-decides).
//
//   budget          = Σ over pods (pool max per role) + transient + superuser + clinical reserve
//   max_connections = budget (never below the PostgreSQL 140/40 default), or an explicit
//                     postgresMaxConnections that must hold the budget (an over-budget pool set refuses)
//   postgres memory request = typical + perConnectionMiB × (max_connections − 140) + /dev/shm
//                     (/dev/shm = postgresShmMiB + max(1, max_parallel_maintenance_workers) x
//                     maintenance_work_mem when the settings name maintenance_work_mem)
//                     (the memory-backed /dev/shm volume is charged to the Pod)
//   evaluator memory request = baseMiB + perResidentMiB × residentMax,
//                     NS_EVALUATOR_RESIDENT_MAX = residentMax (requests only, no limit)
//   evaluator V8 heap ceiling = ceil(heapHeadroom × memory request), passed as the node flag
//                     --max-old-space-size (MiB) in the evaluator command. Without it V8's default
//                     old-space limit (about 4 GB on the 64-bit Node 24 image) ends the process
//                     ("JavaScript heap out of memory", exit 139) below the planned request.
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
//   tenant-admin: 40 with every owner option (owner-preview.js), operation pool included; fixed literals
//   admin:        15 (ownership 4, registry 1, sessions 4, provisioning 4, connector sources 2); fixed
//   vcpool:       10 when enabled (secrets 4 secrets/postgres.js:44, activity 2 tenant-activity/postgres.js:61,
//                 registry view 2 tenant-connector/registry-view.js:18, definitions 2 postgres-sources.js:59); fixed
//   transient:    single Clients for health and readiness, about 3 at once per serving Pod (role-health.js:43,
//                 role-readiness.js:37)
{
  defaults:: {
    pools: { api: 4, realtime: 4, evaluator: 8, operation: 8, read: 2 },
    // Fixed per-process pools (source literals at core 80972e7ae).
    fixed: { api: 10, realtime: 5, evaluator: 6, 'tenant-admin': 40, admin: 15 },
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
    evaluatorMemory: { baseMiB: 1483, perResidentMiB: 4.97, heapHeadroom: 1.26 },
    residentHeadroomZ: 4.5,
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
    assert std.isNumber(em.heapHeadroom) && em.heapHeadroom >= 1 && em.heapHeadroom <= 4 : 'evaluatorMemory.heapHeadroom must be a number from 1 to 4 (the V8 heap ceiling is never below the memory request)';
    local perConn = std.get(c, 'postgresPerConnectionMiB', d.postgresPerConnectionMiB);
    assert std.isNumber(perConn) && perConn >= 0 : 'postgresPerConnectionMiB must be non-negative';
    // Effective maintenance_work_mem (tier settings, then explicit postgresSettings; nightscout.libsonnet
    // postgresSizing), in MiB; PostgreSQL units kB/MB/GB/TB, a bare integer is kB.
    local tierName = std.get(c, 'postgresSizing', null);
    local tierSettings = if tierName == null then {} else std.get((import 'postgres-sizing.json').tiers, tierName, { settings: {} }).settings;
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
    } + (if vc.enabled(c) then { vcpool: vc.fixedPool } else {});
    // vcpool (vcpool.libsonnet): one Pod when enabled, fixed pools only; absent when off.
    // api rolls with the default 25% surge (api-rolling-update): its surge Pods hold their pools
    // beside the old ones while a rollout runs, so they are in the budget.
    local pods = { api: api + std.ceil(api / 4), realtime: kr, evaluator: ke, 'tenant-admin': 1, admin: 1 } + (if vc.enabled(c) then { vcpool: vc.pods(c) } else {});
    local pools = std.foldl(function(s, r) s + pods[r] * perPod[r], std.objectFields(pods), 0);
    local podCount = std.foldl(function(s, r) s + pods[r], std.objectFields(pods), 0);
    // K change overlap (K-CHANGE-A1): between `tk apply` and `tk prune` the old set (K old, previousSlices
    // or, when not stated, the new K) serves at its full pools while the new set (K) waits unready at
    // owner open. A waiting Pod has opened what precedes the owner: operation pool, registry 2 and the one
    // owner attempt (evaluator also its read pool); the pgstream/data pools open after it. Read-derived at
    // core 1978ffd29 (evaluator-preview.js registry before writer-driven open; preview-realtime.js registry
    // before ownership.start); the harness reads connections back against it. Budget the larger of the
    // steady set and the overlap, never the sum of two steady sets.
    local previous(role) = std.get(std.get(c, 'previousSlices', {}), role, pods[role]);
    local waiting = {
      realtime: p.operation + 2 + 1,
      evaluator: p.operation + p.read + 2 + 1,
    };
    local overlapRole(r) =
      local old = previous(r);
      { pools: std.max(0, old * perPod[r] + pods[r] * waiting[r] - pods[r] * perPod[r]), pods: old };
    local overlap = { [r]: overlapRole(r) for r in ['realtime', 'evaluator'] };
    local overlapPools = std.foldl(function(s, r) s + overlap[r].pools, std.objectFields(overlap), 0);
    local overlapPods = std.foldl(function(s, r) s + overlap[r].pods, std.objectFields(overlap), 0);
    local transient = d.transientPerPod * (podCount + overlapPods);
    local budget = pools + overlapPools + transient + d.superuserReserved + d.clinicalReserved;
    local explicit = std.get(c, 'postgresMaxConnections', null);
    assert explicit == null || (integer(explicit) && explicit >= 44 && explicit <= 10000) :
      'postgresMaxConnections must be null or an integer from 44 to 10000';
    local maxConnections = if explicit == null then std.max(d.postgresDefault, budget) else explicit;
    assert explicit == null || maxConnections >= budget :
      'postgresMaxConnections ' + maxConnections + ' is below the connection budget ' + budget +
      ' (pools ' + pools + ' + transient ' + transient + ' + superuser ' + d.superuserReserved + ' + clinical reserve ' + d.clinicalReserved + ')';
    local z = std.get(c, 'residentHeadroomZ', d.residentHeadroomZ);
    assert std.isNumber(z) && z >= 0 && z <= 10 : 'residentHeadroomZ must be a number from 0 to 10';
    local mean = c.tenantCount / ke;
    local owned = std.ceil(mean);
    local residentMax = std.min(c.tenantCount, std.ceil(mean + z * std.sqrt(mean * (1 - 1 / ke))));
    local memoryRequestMiB = std.ceil(em.baseMiB + em.perResidentMiB * residentMax);
    local heapMiB = std.ceil(em.heapHeadroom * memoryRequestMiB);
    {
      pools: p,
      perPod: perPod,
      pods: pods,
      poolConnections: pools,
      kChangeOverlap: overlap,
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
        heapHeadroom: em.heapHeadroom,
        heapMiB: heapMiB,
      },
      // The evaluator command: the V8 heap ceiling is a node flag, never NODE_OPTIONS (the private
      // role environment refuses NODE_OPTIONS in both bindings).
      evaluatorCommand: ['node', '--max-old-space-size=' + std.toString(heapMiB), 'deploy/multitenant/entrypoint.js', 'evaluator'],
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
}
