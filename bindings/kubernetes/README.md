# Kubernetes binding

This package binds the current core and deployment source to ordinary Kubernetes resources.
Each role runs in its own workload (decisions `k1-per-role-deployments`,
`statefulset-ordinal-scaling`, `api-rolling-update`): api is a Deployment with the default
`RollingUpdate` strategy, `apiReplicas` replicas (two or more) and a PodDisruptionBudget
(`maxUnavailable: 1`); tenant-admin is a one-replica Recreate Deployment; evaluator and realtime are StatefulSets whose Pod ordinal is the slice. The shared `cohort`
StatefulSet is retired. Live correctness and repeatability remain
**UNMEASURED** until the selected tuple completes its synthetic network baseline.

`lib/ns/nightscout.libsonnet` exposes `new(overrides)` with package-local imports.
`environments/separate-k1/inputs.json` and `environments/synthetic/inputs.json` are render examples
with unavailable image references. Supply verified immutable image references before applying.
The original `check/golden/preview.yaml` is a historical capture. Current checks render their
inputs and verify their contracts; the historical capture grants no current qualification.

## Source and runtime ownership

The image contains core and deployment bytes; the Kubernetes binding has its own later commit.
Set `imageDeployCommit` to the deployment bytes in the image and `bindingIdentity` to the package
commit. Image identity is the immutable image digest (the Pod `imageID`), not a source-file
checksum. A local Docker image ID is not a pullable OCI manifest digest. Image delivery needs
operator-supplied, verified registry references or another explicitly qualified delivery path.

| Source capability | Kubernetes binding |
|---|---|
| API, realtime, evaluator, tenant-admin | api: a Deployment, RollingUpdate (Kubernetes defaults), `apiReplicas` (2–16) replicas, a PodDisruptionBudget. tenant-admin: one Deployment, Recreate, one replica. evaluator, realtime: StatefulSets (slice = pod index), each with a PodDisruptionBudget (maxUnavailable 1) per set and a default hostname topology spread per set (maxSkew 1, ScheduleAnyway, selecting component plus the slices label; an authored placement `topologySpreadConstraints` replaces it). Private HTTP between roles |
| PostgreSQL | Explicit supplied image digest and the source connection settings; image entrypoint retained for initdb |
| Source bootstrap | Explicit no-retry Job with a finite deadline; consumes seeded credentials, creates the logins and grants each its process's group role (the one `nightscout` schema and its NOLOGIN group roles come from core's baseline migrations), and creates the Vault tokens; each role mounts its scoped credential Secret |
| Role Vault policies | Kubernetes-auth helper imports each source-created role policy (api, admin, tenant-admin, vcpool) into that role's own Kubernetes auth role; a projected audience-bound token feeds each role's native Vault Agent sidecar, and the role reads the sink (tokenFile) |
| Admin | Core admin entrypoint with mounted credentials and its Pod IP from the downward API, behind a ClusterIP and operator-only NetworkPolicy |
| UI and edge | Source UI preload/command and byte-identical nginx asset; ClusterIP consumer entry |
| Tenant provisioning | An independent lab Job provisions synthetic tenants through the private admin API. |

Core derives role configuration from declared settings; authority is the grants core's baseline gives each login's group role.
The binding supplies deployment addresses and scoped credential files.
api uses RollingUpdate with `maxUnavailable: 0` and a 5 s `preStop` sleep (the Pod keeps serving while
its endpoint leaves the Service, then drains on SIGTERM; C5); the other Deployments use
Recreate, StatefulSets the ordinary rolling update, and no HPA is generated.
Separate experiment namespaces have separate databases/Vault state.

## Slices (realtime K)

`slices.realtime` (default 1, or the `postgresSizing` tier's K below; 1 to 42, C5(6) as amended 2026-12-04) is the one value that sets both the realtime
StatefulSet's `replicas` and the `NS_SLICE_COUNT` it renders into the Pod template. Each Pod reads
its ordinal from the `apps.kubernetes.io/pod-index` label through the downward API
(`NS_SLICE_ORDINAL`) and owns the tenants with `sha256(tenant) mod K == ordinal` (core
`lib/pool-membership/slice.js`). The StatefulSet is named for its K, `realtime-k<K>`, so Pod `i` is
`realtime-k<K>-<i>.realtime-peers`. Change K only through `slices.realtime`; a bare `kubectl scale`
leaves the env at the old K, and a Pod whose ordinal is at or above K owns nothing. A K change renders a
new StatefulSet and removes the old one: see "Changing K" below.

At K>1 the binding adds a `socket-edge` Deployment (core's `nightscout multitenant socket-edge`, conformance-tested
against `slice.js`) that routes each tenant's realtime connections to its owning Pod by its stable
DNS name `realtime-k<K>-<n>.realtime-peers`; the edge nginx `realtime` upstream points at it, and the
evaluator receives `NS_REALTIME_SLICE_PEERS` in ordinal order. At K=1 none of this is rendered.
socket-edge runs min(K, 16) replicas unless `socketEdge.replicas` states a count (1 to 16); every replica
routes all K slices by the same static map and holds no session state.
The socket-edge runs the stock image's `nightscout multitenant socket-edge` (core `lib/server/serve/realtime-route-map.js`
loads its route map). The loader takes any K core's slice function takes (`lib/pool-membership/slice.js`, at most 1024) and has no map
size limit of its own. Images built from a deploy commit before the slice-count removal (2026-12-04) refuse a realtime K above
their fixed bound (8, 32 or 42) when the socket-edge starts, so a K above the image's old bound needs an image built from a
deploy commit that includes the removal.

## Roles' peer list (`edge.rolePeers`)

`edge.rolePeers` is required: a non-empty list of IP addresses or CIDRs, rendered as `TRUST_PROXY` on api, realtime,
tenant-admin and the ui (the socket-edge runs the ui container) because every multitenant role refuses to start without
it (decision `deployment-ingress-peer-list-trust`). List what connects to the roles, the edge nginx and socket-edge
Pods: the cluster's Pod CIDR, or their pinned addresses. It is a separate set from `edge.trustedPeers` below.
`check/invariants.js` (`trust-proxy`) reads it back from the inventory and the rendered containers.

## Edge: forwarded headers from trusted peers

`edge.trustedPeers` (a list of IP addresses or CIDRs, absent by default) names the peers in front of the
edge, an operator's TLS terminator or hostname lookup, whose `X-Forwarded-Host` and `X-Forwarded-Proto` the
edge passes to api and realtime (decision `deployment-ingress-peer-list-trust`); it renders into the asset's
`geo $edge_trusted_peer` and nothing else. From any other peer, and from every peer when the list is absent,
the edge clears both, as before; the ui never receives them. The roles use them for the public origin only,
never to select the tenant, and on the current core a role in `direct-alias` mode refuses any
`X-Forwarded-Host`, so list peers only for roles set up to trust the edge. With a LoadBalancer the peer the
edge sees depends on the Service's `externalTrafficPolicy` (SNAT to a node address with `Cluster`): measure
the address before listing it. The socket-edge (K>1) routes by `Host` and forwards both headers unchanged.
Same rule as Compose `NS_EDGE_TRUSTED_PEERS`; `check/edge-trusted-peers.test.js`.

## Evaluator K

`slices.evaluator` (default 1, at most core's slice limit, 1024) sets the evaluator StatefulSet's `replicas` and its
one environment value `NS_EVALUATOR_SLICES` (decision `statefulset-ordinal-scaling`). The
StatefulSet is named for its K, `evaluator-k<K>`, and governed by the headless `evaluator` Service on 19002, so
Pod `evaluator-k<K>-<i>` is `evaluator-k<K>-<i>.evaluator`. At K=1 the one Pod is the unsliced evaluator.

At K>1 each Pod derives its ordinal and slice from its hostname and K. There is no shell shim, no
downward-API field and no per-ordinal Service. A Pod whose ordinal is K or more owns nothing and is
not refused; keeping `replicas` equal to K is the binding's job. Compose takes the same path by
giving each evaluator service `hostname: evaluator-<i>` and the alias `evaluator-<i>.evaluator`.

**K from the roster (C5(3)).** `evaluatorTenantsPerSlice` is the planned number of served tenants
per evaluator slice. When it is set and `slices.evaluator` is not authored, the binding derives
`slices.evaluator = ceil(tenantCount / evaluatorTenantsPerSlice)`; an authored `slices.evaluator` is the
operator override and wins. With neither, K is 1. K follows the inputs (C5(6)); the binding refuses only a K above core's
slice limit (1024, `lib/pool-membership/slice.js` MAX_MEMBERS), and a derived K above it names the smallest target that
fits (`ceil(tenantCount / 1024)`). The target comes from the capacity runs (the evaluator stage's level, C5(3) and C5(7)); the
binding has no default for it. A roster change that moves the derived K is a K change: see "Changing K" below. The render inventory reports the resolved `slices`.

**K per tier** (maintainer rulings 2026-12-02, alignment execution log `6af8c1b3e0` item 3, `82ea55e93f` and
`d8f296a7a4`, and the ready-bound rule of 2026-12-03; provisional, refitted from the first operator's observed per-slice
use). The `1k`, `3k`, `5k` and `10k` `postgresSizing` tiers also carry the application K, sized on g-8vcpu-32gb application
nodes for the slower Xeon 8168 a DigitalOcean g- pool may draw: 1k evaluator K 2, realtime K 5; 3k 6 and 13; 5k 9 and
21; 10k 17 and 42. Evaluator K is sized by T1 at planned peak (C5(3)). Realtime K is sized so that a slice's priming after a planned
restart, 20 s + busiest slice x 0.225 s (busiest by the binding's own residentMax rule), fits the 90 s ready bound.
Each slice role runs at least 2 slices. 10k's realtime K 42 is the reason the realtime bound is 42 (C5(6), amended
2026-12-04); evaluator K stays 1 to 32. A role's authored
`slices` value wins, and `evaluatorTenantsPerSlice` wins over the tier for the evaluator. The tier's `appNodeSize` is
recorded in the inventory, not enforced. The same tiers carry `roleRequests`, each slice's use at the tier's slice
size: realtime 210m/1800Mi (1k), 245m/2000Mi (3k), 250m/2100Mi (5k, 10k) (memory at the largest slice, every tenant
watched), evaluator 1000m at every tier (one core: a single-threaded process cannot use more; soak-measured 0.65-0.98 core per pod at 500 tenants per slice, 3k) (its memory stays the residentMax plan below). Realtime runs with a memory limit of 1.75 x its request and
`--max-old-space-size` = 0.75 x that limit (see the memory rule below). No CPU limit. An authored `resources` value wins per field. A tier's K-change ceiling is 2 x K, at most the role's bound (evaluator 32, realtime 42): the 5k tier's
realtime ceiling is 42, so the 5k -> 10k doubling (21 -> 42) needs no PostgreSQL restart.
Basis in the tier file's comment.

- **Seed with the same K:** `NS_EVALUATOR_WORKERS=K scripts/secrets.sh seed ...` (the inventory's
  `seed.environment` names it). A K change does not need a fresh namespace ("Changing K"); whether a move
  between K=1 and K>1 needs a re-seed (`NS_EVALUATOR_WORKERS` changes the seed's role directories) is for the drill to show.

Role Secret files are copied from Kubernetes symlinks into regular 0400 files inside private 0700
directories. This includes extensionless source token files. The installer test passes the copied
admin environment through the actual source environment reader and confirms it refuses group-readable
input. No Secret or literal credential is rendered.

## Changing K (evaluator or realtime)

A K change is one apply that creates the new set and one prune that removes the old (maintainer ruling
2026-12-02, alignment execution log `8760fea88d`). It replaces a rolling update across two Ks, which cannot
keep one writer per tenant: a Pod at the new K and a Pod at the old K would own overlapping tenants.

What changes in the render when `slices.evaluator` or `slices.realtime` changes:

- The StatefulSet is a different object: `evaluator-k<K>` / `realtime-k<K>`. Its selector, Pod template and
  PodDisruptionBudget (named the same) carry the label `nightscout.org/slices: "<K>"`, so the old and the new
  Pods never share a selector. Services and NetworkPolicies select by component only and span both sets. The
  hostname spread selects its own set (component plus the slices label), so the new set spreads on its own: a
  spread that counted the old set put both new Pods of a K 3 to 2 change on one node (K-CHANGE-A1 drill,
  n = 1).
- Every address names the set: `NS_EVALUATOR_SLICE_URL` and `NS_REALTIME_SLICE_URL`, the evaluator's
  `NS_REALTIME_SLICE_PEERS`, and the socket-edge route map upstreams.
- PostgreSQL keeps one Pod template across a K change inside a tier (below), and the namespace quota allows
  the old set.

Procedure, run from this directory with the same inputs except the new K. Between the two commands the new
Pods start and wait unready: at owner open core retries while the old set holds the tenants, then takes them
once the old Pods exit. `tk prune` ends the old Pods, so the new set becomes Ready. The pause is global for the
role being changed. The order differs by role.

**Evaluator K change: apply, then prune.**

```bash
tk apply environments/<env> --dangerous-auto-approve   # creates the new set; the old set keeps evaluating
tk prune environments/<env> --dangerous-auto-approve   # deletes what the render no longer holds: the old set
```

The old evaluator set keeps evaluating until the prune. K-CHANGE-A1-DRILL measured an evaluator K change
(2 -> 3, 3 -> 2, 200 tenants): new Pods Ready 5.5-6.5 s after the prune and the backlog cleared within about 23 s.
The realtime set rolls one slice at a time at apply (its peer list changes), so viewers keep their sockets during
an evaluator K change.

**Realtime K change: apply, wait until every new realtime Pod is Running, then prune at once.**

```bash
tk apply environments/<env> --dangerous-auto-approve   # creates the new set and restarts socket-edge: every socket drops
kubectl -n <namespace> get pods -l app.kubernetes.io/component=realtime,nightscout.org/slices=<new K>   # repeat until all K are Running
tk prune environments/<env> --dangerous-auto-approve   # at once: deletes the old set
```

The old realtime set does not keep serving between the two commands. The apply restarts the socket-edge
Deployment (Recreate) with a route map that names only the new set, so every viewer socket drops at once and
reconnects to a new Pod. That Pod is still waiting at owner open, so socket-edge answers 503 with a
`Retry-After` until the prune. The old set holds the slice owners but has no sockets, so the time between apply
and prune is a viewer outage. Wait for `Running`, not for Ready: the new Pods become Ready only after the prune,
when they take the owners, listen and prime (C5(6)). A new Pod logs `Slice owner held by another process at start`
while it waits (`POSTGRES_OPERATIONAL_OWNER_CONFLICT` where an old Pod has the same ordinal,
`REALTIME_MIXED_LAYOUT_REFUSED` for an ordinal the old set does not have). If a new Pod is not yet scheduled or its
image is not yet pulled when you prune, that time is added to the outage. One writer per tenant does not depend on
the timing, because the owner lock fences the slices. RT-KCHANGE-PRUNE measured realtime K 2 -> 3 (kind,
20 tenants, 16 watched, n = 1 per arm):

| prune after apply | first frame from the new set, after apply (16 tenants) | socket-edge 503s | realtime 503s / handshake refusals | samples holding two realtime layouts |
|---|---|---|---|---|
| 60.1 s (fixed hold) | 63.1-67.3 s | 1,123 (+7.1 to +62.1 s) | 0 / 0 | 0 of 20 |
| 6.9 s (new Pods Running and waiting) | 10.4-15.8 s | 6 (+9.0 to +9.8 s) | 0 / 0 | 0 of 14 |

In both arms the new Pods listened 1-3 s after the prune, became Ready 12-13 s after they began listening
(10 s settle plus the probe), and served frames before they were Ready. PostgreSQL did not restart.

- **`injectLabels`.** Tanka prunes only objects carrying its environment label, which it adds when the
  environment's `spec.json` sets `injectLabels: true` (all three environments here do). Objects applied
  before that was enabled carry no label: delete the old unlabelled `evaluator` and `realtime`
  StatefulSets and their PodDisruptionBudgets once by hand; `tk prune` removes sets from the next K change on.
- **Prune cannot be folded into the apply for this Tanka version.** Measured against `tk` v0.20.0: `tk apply
  --help` lists no prune flag, and `tk prune <path>` is a separate command. A GitOps applier with prune
  enabled does it in one step. Skipping `tk prune` keeps one writer per tenant but leaves the new set waiting
  unready. For the evaluator the old set keeps evaluating every tenant meanwhile. For realtime no viewer
  receives frames until the prune, so run it as soon as the new Pods are Running.
- **PostgreSQL restarts only on a tier change (or a K above the tier ceiling).** `max_connections` is in the
  PostgreSQL Pod template. A tier that carries `slices` (1k, 3k, 5k) renders it from the connection budget at
  2 x the tier's own K per role (`kChangeCeilingFactor`; the tier's constant: 1k 4 and 4, 3k 12 and 18), so any
  K change whose steady budget fits that value renders the same PostgreSQL Pod template and leaves PostgreSQL
  running; `previousSlices` is not an input. Still restarting PostgreSQL: a change of tier, of `apiReplicas`,
  of `pools`, of vcpool, an authored or changed `postgresMaxConnections`, and a K whose budget exceeds the tier
  value (the render refuses, naming the tier; raise `postgresMaxConnections` and accept one restart). With no
  tier, or a tier without `slices` (10k), `max_connections` still follows K, so every K change restarts it:
  pin `postgresMaxConnections` to the larger K's budget first.
- **K down and the quota.** The namespace quota allows each sliced set its own copies plus the larger of its
  own and the ceiling (the tier's 2 x K, else 2 x the rendered K), so a K down from inside a tier's ceiling
  applies as it stands. Without a tier, a K down by more than half in one change (8 to 2) exceeds the quota
  and the new Pods are refused: step down in halves or pin the namespace's quota by hand.
- **Compose** has no StatefulSet: a K change there is a re-render and `docker compose up --remove-orphans`.

**Connection budget.** There is no separate overlap term. A waiting new Pod held 3 connections in the drill
(n = 1: S1 3 x 3, S2 2 x 3; the old term budgeted 13 per Pod), the budget counts every Pod at its pool
maximum, and the drill's client backends peaked at 121 against `max_connections` 425. Read-derived limit: an old
set at the tier ceiling beside a new set of 3 connections per Pod is up to 3 x the ceiling above the budget at
the ceiling; those are pool maximums, never all open at once.

## PostgreSQL sizing and its own node

One PostgreSQL primary, on its own node, sized vertically. `postgresSizing: '1k' | '3k' | '5k' | '10k'` selects a
tier from `lib/ns/postgres-sizing.json`: server settings (`-c` flags), CPU and memory requests (memory never
below the planned connection and `/dev/shm` figure) and, in dynamic storage mode, the claim size. Explicit
`postgresSettings`, `resources.postgres.requests` and `storage.postgres` each win over the tier.
`max_connections`, `reserved_connections`, `shared_preload_libraries` and `track_io_timing` stay owned by
the binding and are refused in either place. A restored fixture claim (existing-claim mode) is sized by
whoever restores it: use at least the tier's `claim`. The tier figures come from the 10k packets
(database 44-50 GB; read-derived for 5k and 1k) and stay provisional until the ladder measures them; the 3k tier is
measured at 3k (K5 rerun and L-DEEP, basis in the file's comment).

**Sizing the PostgreSQL volume** (maintainer ruling 2026-12-02; the model is `storage.py` in the alignment
repository's `tools/mt-bench/capacity-model`, table in `out/storage-projection-table.md`). The tier `claim` is the
no-history case: 1k 110 GiB, 3k 300 GiB, 5k 490 GiB, 10k 980 GiB. Size the volume as follows.

1. Size for 12 months of projected data, including any history you migrate in. A site grows by about 263.8 kB per
   tenant-day (24.1 GB a month at 3k tenants, 8.0 GB at 1k), plus a fixed amount per tenant. Migrated history adds a
   large block on day one: read the row for your tenant count and migrated share in the table, not the tier claim.
2. Add WAL headroom: 1.5 times the tier's `max_wal_size` (`max_wal_size` is a soft limit, and a restore or bulk load
   reaches it).
3. The second term: the volume must also be large enough that the 70 % alert does not fire the day a cohort's history
   lands. The result is the larger of (12-month data plus WAL headroom) and (data at day zero, including the
   migrated history, plus WAL headroom) divided by 0.70. Round up to 10 GiB.
4. Grow the volume online when the alert fires (DigitalOcean block volumes expand without a restart); the 70 %
   alert leaves 30 % of the volume, several months of growth, to do it. Shrinking is not possible, so size to
   the rule, not above it.

The restore peak of the fixture tool (temp and staging files while a large fixture loads) is a test-harness
figure, not an operator figure, and is not part of this rule; the capacity test cases size their own volumes from
their measured restore peak. Runbook option: for a one-off restore of a large database an operator may load at
`wal_level` `minimal`, which writes much less WAL. It needs two restarts (into `minimal`, then back to `replica`)
and a fresh base backup afterwards, because backups and replicas taken before the switch cannot be continued
across it. Do not size the volume for that mode.

**Volume growth alert.** `observability/alerts/multitenant.rules.yml` ships `PostgresVolumeUsageHigh`, which fires
when the PostgreSQL data volume is more than 70 % full for 15 minutes (needs the kubelet volume metrics in your
Prometheus). Text: "PostgreSQL data volume is more than 70 % full. Grow the volume online now: the claim has
about 30 % left, which at the projected growth is months, not days. Do not wait for it to fill; a full volume
stops PostgreSQL, and every Nightscout site on it stops with it." Without a Prometheus, check
`df` on the data volume at the same threshold.

`postgresNode: { nodeSelector: {...}, taint: { key, value } }` gives the postgres Pod that node selector and a
`NoSchedule` toleration for `key=value`, added to the run's own `placement.tolerations`. The render refuses
any other workload that would tolerate the key, a `placementByWorkload.postgres` beside it, and a
`placement.nodeName`. The node pool and its taint are made by the operator, for example (not run by any tool
here):

    doctl kubernetes cluster node-pool create <cluster> --name <run>-pg --size m-16vcpu-128gb --count 1 \
      --taint nightscout.org/dedicated=postgres:NoSchedule

with `postgresNode: { nodeSelector: { "doks.digitalocean.com/node-pool": "<run>-pg" }, taint: { key:
"nightscout.org/dedicated", value: "postgres" } }`. `NoSchedule` affects only new scheduling: a new pool has no
Pods, and nothing already running elsewhere is evicted. Without either input the render is unchanged
(`check/postgres-sizing.test.js`).

## Lab metrics (opt-in)

`labMetrics: {enabled: true}` adds, in the run namespace only: one Prometheus Deployment (pinned
digest, admin API on for a TSDB snapshot before teardown, emptyDir storage), a `postgres_exporter`
sidecar in the postgres Pod (Unix socket, local superuser, `pg_stat_statements` with query text,
and lab queries for `pg_stat_io` and backends by
`application_name`), and `NS_METRICS=true` on api, evaluator, realtime and tenant-admin. Prometheus
discovers Pods through each `<role>-internal` Service's EndpointSlices, so every evaluator ordinal
is its own target, under a namespace Role (get/list/watch Pods, Services, Endpoints,
EndpointSlices). No cluster-scoped object, operator, kube-prometheus-stack or Grafana. Off (the
default) renders byte-identically to a binding without the component (`check/lab-metrics.test.js`).

## Per-role contracts

`lib/ns/components.libsonnet` renders one workload per role from the shared role Pod template
(`roleTemplate`, not rendered itself). Each role owns a private ClusterIP Service at
`<role>-internal`, on ports 19001–19004 for API, evaluator, realtime and tenant-admin respectively.
Private Services publish addresses before clinical
readiness so lifecycle readiness cannot deadlock startup. Core still checks its own
storage admission on each contract.

Each role receives its private HTTP listener and peer Service addresses in the Pod environment.
Every role that calls Vault (api, tenant-admin, admin, and vcpool when on) carries the native Vault Agent
sidecar and reads the Agent's token sink at `/run/ns-vault/token` (`NS_VAULT_TOKEN_FILE`) at every Vault
call. Each runs as its own service account (`ns-cohort` for the api, `ns-tenant-admin`, `ns-admin`,
`ns-vcpool`) bound to its own Kubernetes auth role, whose policy is that role's own policy plus token
renew and lookup (`ops/vault-kubernetes-auth.js`); the Agent renews the token and logs in again before
the maximum TTL (`vaultAgent` inputs, 1 h and 24 h). The fixed-id tokens the provision Job creates stay in
the role Secrets as the manual fallback (`operator/runbooks/vault.md`). Checked by `check/invariants.js`
`vault-agent-token-source`.

The deployment signing secret (decision `deployment-signing-secret`) is one Secret,
`ns-signing-secret`, seeded once by `scripts/secrets.sh seed` and mounted read-only at
`/run/ns-signing/signing-secret` (`NS_SIGNING_SECRET_FILE`) into exactly the roles that issue tokens:
api, admin and tenant-admin (checked by `check/invariants.js` `signing-secret-one-object`). Vault
holds no copy and the Agent renders only its token. Production may fill that Secret from Vault with
an operator; no Agent renders it. A fixture carries that one object: a
restore re-creates the seed run's Secrets, `ns-signing-secret` among them, because the restored
PostgreSQL holds public keys derived from it and issuers refuse a key they cannot derive
(`SIGNING_KEY_MISMATCH`).

Default deny ingress and directed policies admit the four roles and the operator to private role
ports and edge/operator to consumer API/realtime ports. Public
Services and edge routes do not expose private listeners. Actual NetworkPolicy enforcement requires
a live negative connectivity check.

Two images, both by digest. `images.app` is the stock core image (core's own `Dockerfile` at `sourceCommit`): every
serving container (api, realtime, evaluator, tenant-admin, admin, vcpool, ui, socket-edge) runs it with core's command,
`node bin/nightscout.js multitenant <role>` (through node so the binding's V8 heap flag applies), and so does the
device-status seal CronJob (`node scripts/seal-devicestatus.js`). `images.tooling` is built FROM that image with this
repository's Compose tree added at `deploy/multitenant` (`bindings/compose/multitenant/Dockerfile`); only one-shot Jobs
run it: the provision Job's steps, the primer and the connector entry, plus the offline seed below. The render invariant
`stock-image-roles` refuses deployment code anywhere else (`check/stock-image.test.js`).

Secrets flow into Jobs and roles, never out (decision `provisioning-secrets-in`).
`scripts/secrets.sh seed` creates the role credentials before apply
in the tooling image (`ops/seed.cjs`, which runs the deployment's
`credentials.js` and `render.js`). The provision Job only reads its mounted
`ns-credentials-postgres` and `ns-credentials-vault` Secrets to create the PostgreSQL roles and the
Vault tokens with the seeded ids. Vault's own unseal key and root token come from its
initialization and stay on the Job's `provision-state` volume.

Vault unseal: the Vault Pod's `unseal` sidecar unseals it after any restart from Secret
`ns-vault-unseal`, which the provision step `vault-unseal-custody` fills with the unseal key alone
(never the root token) on every apply and restore. The step's ServiceAccount has a Role with `get` and
`patch` on that one Secret name and no `create`, `list` or `watch`; the render creates the Secret with
no data so a re-apply leaves the key in place; the sidecar mounts no service-account token; a cold
backup does not carry the Secret. A key beside Vault suits the lab; production uses a KMS, transit
Vault or an HSM. See [the Kubernetes runbook](../../operator/runbooks/host-and-dependency-replacement.md#kubernetes-binding).

Memory: every long-running role has a memory limit (1.75 x its request; nginx 2 x, PostgreSQL 1.25 x,
Vault 256Mi, the unseal sidecar 64Mi) and every Node role a V8 heap ceiling of 0.75 x its limit
(`--max-old-space-size`), so a role over its limit is restarted alone and the node stays Ready. An
authored limit replaces the factor and the heap follows it; one below the request refuses to render. No container holds output for
export and nothing waits for an acknowledgement.

The device-status seal job (`lib/ns/seal.libsonnet`) is always rendered: CronJob `devicestatus-seal`, hourly at minute 17,
`concurrencyPolicy: Forbid`, `startingDeadlineSeconds` and `activeDeadlineSeconds` 1,800 (the period is 3,600), running
`node scripts/seal-devicestatus.js`. Its two dedicated logins are seeded with the
other credentials: `ns-credentials-seal` (passwords; only the provision Job's bootstrap container mounts it, as an optional
volume so a fixture restored from before the seal logins still starts) and `ns-config-seal` (connection strings; only the
CronJob references it, as `NS_DEVICESTATUS_SEAL_URI` and `NS_DEVICESTATUS_SEAL_OWNER_URI`). A restored fixture needs both Secrets
created, with `scripts/secrets.sh seal-seed <namespace> <tooling image>` after its Secrets are imported and before the stores are
installed (it adds those two and changes no other Secret; both present is a no-op, one present is refused), and `bootstrap`
(the provision Job) run once before its first seal run. Maintenance health: a missing partition for tomorrow, or a failed
tenant, exits 1 with `nextDayPartition` false in the job's one JSON log line, which shows as a failed Job (`kubectl get jobs`);
it never changes a serving role's readiness, and there is no metrics endpoint.

The legacy move controller (core `lib/legacy-move`) is on in admin as on Compose: every seed makes its login's password,
`ns-credentials-migration` (only the provision Job's bootstrap container mounts it, optional; bootstrap creates the login
`ns_migration`, a member of `nightscout_migration`), and the admin document `ns_migration_pg` in `ns-config-admin`. Admin carries
`NS_MIGRATION_MULTITENANT_URL=http://api:1337` and core's comparator. The cohort history load (core C6(3), ruled
2026-12-01) runs as admin's child and writes as the migration login: `NS_MIGRATION_LOADER` is unset, so core runs its
own `nightscout load` with its target from `ns_migration_pg` in the process (core `lib/legacy-move` loaderOf; no
connection string is rendered). The load's restore-mode inserts are the grants of `nightscout_migration` in core's baseline. Archives
go to a 1 GiB disk-backed scratch volume at `/run/ns-migration-out`. Each cohort tenant's root secret (`<id>`) and legacy
environment (`<id>.json`) come from the optional Secret `ns-migration-cohort`, mounted at `/run/ns-migration-cohort`,
which the operator creates; the kubelet fills an optional Secret volume created after the Pod starts on its next sync. The
legacy adapter stays the operator's command and is not rendered, as on Compose. `move.js` reaches admin from a pod labelled
`app.kubernetes.io/component=operator` (`admin-from-operator`).

For tenant-admin, Recreate and one replica express rollout intent. They do not prove old-backend termination for a
manual Pod delete, partition or restore. Qualification must observe the actual old process/backend
termination or fencing.

## Inputs and storage

PostgreSQL `max_connections` is rendered from the connection budget
(`lib/ns/connection-budget.libsonnet`): the pool maximum of every role process times its Pods (api
counted with its default 25% rollout surge), about
three transient health and readiness clients per serving Pod, the three superuser slots and the 40
clinical slots (`reserved_connections`). It is never below 140. Pool sizes are inputs
(`{"pools": {"api": 4, "realtime": 4, "evaluator": 4, "operation": 8, "read": 2}}`, the core
defaults) and reach each role as `NS_POOL_<ROLE>_MAX`. With 2 api replicas and evaluator and realtime
K = 1, 2, 4 and 8 the budget is 205, 248, 334 and 506. A tier with `slices` (1k, 3k, 5k) renders the budget at 2 x its own K per role instead, so a K change inside that
ceiling does not move it (see Changing K); a render above it refuses. An explicit `postgresMaxConnections` (44 to
10,000) must hold the budget, or the render refuses. The PostgreSQL memory request adds 2 MiB per
connection above 140 to its typical request.

The evaluator memory request is `baseMiB + perResidentMiB x residentMax`, with a limit of 1.75 x the request (below). The
defaults, 1483 and 4.97, are typical use (`requests-typical-scheduler-decides`): the least-squares
line through the mean working set of 18 evaluator Pods on the 2026-11-29 K ladder (kind, core
`38be3da67`, 3,000-tenant v2 history, every owned tenant resident; 2 slices at about 1,500
residents and 3 slices at about 1,000), residual sd 40 MiB. About half of the measured Pods sit
above the line. The defaults do not subtract round 4's evaluator saving (0.67 MiB per resident of
V8 heap, measured in process). Below about 400 residents the line overstates use: 200 residents on
DOKS used 1,505 to 1,570 MiB against 2,477 planned. Refit with
`{"evaluatorMemory": {"baseMiB": ..., "perResidentMiB": ...}}`.

Every long-running Node role (api, evaluator, realtime, tenant-admin, admin, ui, socket-edge, vcpool) gets a memory limit of
`ceil(1.75 x request)` and a V8 heap ceiling `--max-old-space-size = floor(0.75 x limit)` (1.3125 x the request), a node
flag in its command, never `NODE_OPTIONS`: like the Compose private role environment, `roleEnv` refuses `NODE_OPTIONS`,
`NODE_PATH`, `PATH`, `LD_PRELOAD` and `NS_ENV_FILE`. The heap derives from the limit, not from the node, so a role over its limit
is OOM-killed and restarted alone while the node stays Ready. 1.3125 is above the 1.2541 the 2026-11-29 K ladder needs (the largest
measured working set over the V8 heap-used floor, 1.392, over the floor's fit `253.5 + 4.4809 x residents`). An authored limit
replaces the factor and the heap follows it; an authored limit below the request refuses to render. Checks `memory-limits` and
`long-running-limits` (check/invariants.js) hold heap <= 0.75 x limit and limit >= request; one-shot Jobs are exempt. At 10,000 tenants
and K=8 the render plans 1,399 residents, an 8,437 MiB request, a 14,765 MiB limit and an 11,073 MiB heap ceiling per evaluator.
Realtime with no tier request uses `400 + 5.7 x busiest slice` (mean + 3 sd), rounded up to 100 MiB; nginx `80 + 0.064 x tenants`
(limit 2 x); PostgreSQL's limit is 1.25 x its request.
The api memory request is 288 MiB on every api Pod at every tier, with a limit of 1.75 x it (504 MiB) and a heap of
0.75 x the limit (378 MiB) (`connectionBudget.api` in the inventory). It is the typical working set measured on the paid
3k runs after core X-1 removed the api's per-tenant cache: median 277 MiB (largest 312) on 2026-12-10, median 254 steady
and 272 across the rolling restart (largest 314) on 2026-12-14, n = 1 each. Nothing in the api grows with the roster
any more, so 1k, 5k and 10k take the same figure (read-derived; not measured on that core). It replaces
`245 + 0.148 x tenantCount` (requests 393Mi at 1k, 689Mi at 3k, 985Mi at 5k, 1725Mi at 10k), fitted when every
Pod cached every tenant it met. An authored `resources.api.requests.memory` wins.
`PREDICTIONS_MAX_SIZE`, the single-site cap on each OpenAPS prediction curve an API v1 device
status stores, is set with a `roleEnv.api` row (for example `{ "name": "PREDICTIONS_MAX_SIZE",
"value": "48" }`). Every API replica gets it, and core gives every tenant that one value with the
single-site rules (unset or invalid `288`, `0` keeps whole curves). It is not a tenant setting
(`check/role-env.test.js`).
`NS_EVALUATOR_RESIDENT_MAX` (`residentMax`) bounds the busiest slice, not the mean: tenant ids are
unknown at render time and ownership is a hash, so a slice owns `Binomial(tenantCount, 1/K)` tenants.
`residentMax = min(tenantCount, ceil(mean + z x sqrt(mean x (1 - 1/K))))` with `mean = tenantCount / K`
and `z = residentHeadroomZ` (default 4.5; the chance that any slice at K <= 8 exceeds it is below
8e-5; 3.4e-5 at 10,000 tenants; at 10,000 tenants it is 9.0e-5 for K=20 and 1.9e-4 for K=32, union bound
over slices of the exact binomial tail; evaluator K is 1 to 32 and realtime K 1 to 42). A slice over its limit evicts and reloads tenants rather than refusing them. A `roleEnv.evaluator` row of the
same name replaces the rendered value. Read the live limit with `SHOW max_connections` and the
planned terms in the render inventory (`connectionBudget`).

All init containers, Vault sidecars and serving/provisioning containers have explicit CPU, memory
and ephemeral-storage requests. The namespace quota allows two copies of each
declared workload so a controller can replace its Pod. It accounts CPU, memory,
ephemeral storage and Pod count. The LimitRange supplies requests when a
container omits them. The default `requests-v1` mode renders limits only when supplied in
`resources.<container-name>.limits`. The shared typical request profile is in `lib/ns/typical-requests.json`. Explicit `limits-v1` selects the legacy bounded profile. `placement` sets Pod scheduling fields;
`placementByWorkload.<name>` overrides them. Supported staging fields include nodeName,
nodeSelector, tolerations, affinity and topologySpreadConstraints. An explicit existing nodeName
requires environment-owned headroom/admission checks; it does not reserve resources.
`imagePullSecrets` names existing same-namespace Secrets and is copied to every Pod template.

| `storage.mode` | Rendered storage | Qualification limit |
|---|---|---|
| `dynamic` (legacy default) | PostgreSQL/Vault claim templates and provision-state PVC | May incur new volume charges |
| `disposable` | Bounded per-Pod emptyDir; no PVC | Backing-store Pod replacement loses state; never a durability result |
| `existing-claim` | Only explicit `storage.claims.{postgres,vault,provisionState}` references (optional `primerResults`) | Requires operator-owned, unshared claims and storage qualification |

`postgresDataChecksums` (null, true or false) sets `POSTGRES_INITDB_ARGS=--data-checksums` on PostgreSQL.
null is on for lab and capacity renders (`profile: 'existing-capacity'` or `labMetrics.enabled`) and off for
the standard render, which is unchanged. It takes effect only at initdb: an existing or restored data
directory keeps the setting it was created with. The inventory records the effective choice and its basis.
Whether production enables checksums, at a small CPU cost per page read, is a separate deployment decision.

`profile: 'existing-capacity'` refuses dynamic storage and public Services. Its gate also rejects
provider-resource manifests, hostPath and unbounded emptyDirs. It cannot prove actual node headroom,
autoscaling behavior, registry allowance, transfer cost or policy enforcement. Lane E owns those
read-only preflight facts. No cloud resource is created by rendering.

Kubernetes native sidecars require a supporting cluster (1.29 or newer for this binding). Use a
compatible kubectl and a CNI that enforces NetworkPolicy. Vault Kubernetes auth requires the named
ClusterRoleBinding to system:auth-delegator in addition to namespace permission. The fixture inventory
names that exact cluster-scoped cleanup object. Tanka v0.20.0 is used for offline eval/show only.

## Inspect and check offline

From this directory:

```bash
tk eval environments/synthetic > /tmp/synthetic-resources.json
tk eval environments/synthetic -e inventory > /tmp/synthetic-inventory.json
tk show --dangerous-allow-redirect environments/synthetic > /tmp/synthetic.yaml
node check/invariants.js
NS_TEST_CORE=/path/to/core node --test check/slices.test.js check/evaluator-slices.test.js check/profiles.test.js
node check/invariants.js --env environments/separate-k1
node --test check/vault-kubernetes-auth.test.js check/installer.test.js
bash check/golden.sh
```

`inventory` is a hidden Jsonnet field and is never applied. It names source/image/binding identity,
run ownership, workloads/commands/budgets, Services, document filenames, Secret references, storage,
the seeded Secrets, where lab client results stay, and the commissioning order.
`check/invariants.js --root <consumer-root> --env <environment>` checks a private consumer without
needing a Compose checkout.

## Export a clean package

After committing the binding, from this directory:

```bash
python scripts/export-package.py --commit HEAD --output <new-absolute-artifact-directory>
```

The exporter uses `git archive` of the exact clean commit. It writes `package/`, `package.tar`, a
checksum receipt, a separate standalone `consumer/`, deterministic resource JSON/YAML and
`fixture-inventory.json`. That independent consumer imports the package without any sibling
Compose path. Private overlays use the same complete immutable `package/`, then supply their own
private inputs and the receipt's binding commit. Do not commit private environment inputs here.

## Operator commissioning boundary

Lane E supplies the actual context, existing-capacity checks, image delivery and scoped commands.
Lane T supplies workload/authority/stored-write/clinical/frame observations. No live operation is
performed by the offline checks above.

1. Inspect the exact rendered objects/inventory and environment preflight. Create only the owned
   Namespace and explicit trust/policy/ConfigMap/store objects. Do not borrow existing workload state.
2. Operator runs `scripts/secrets.sh seed <namespace> <tooling image>` with explicit `NS_KUBE_CONTEXT`,
   matching `NS_RUN_ID` and the binding's `NS_APPLICATION_TOPOLOGY`. The helper verifies Namespace
   ownership, refuses existing Secrets, and needs docker with the tooling image locally.
3. Apply everything once. The provision Job's bootstrap reaches the Vault API over TLS at the
   headless `vault-bootstrap` Service, including during unseal; the serving Service uses Vault
   health readiness. The fixture certificate covers both Service names. The Job completes after
   Kubernetes auth is configured; the roles start from their seeded documents and become ready once
   the schema and their Vault tokens exist.
4. Run the optional primer Job with suspension disabled when synthetic tenants are needed. It
   provisions the `--tenant-count` roster through admin and writes its private results to
   `/run/ns-client` on its own volume: the `primer-results` claim with dynamic storage, a claim
   named in `storage.claims.primerResults`, or otherwise the Pod's disk-backed `emptyDir`. An
   in-cluster consumer mounts that claim; nothing is exported by `kubectl exec`.
5. Observe the tiny synthetic trial under the finite environment deadline. Cleanup verifies actual
   Namespace UID/run label and the exact tokenreview binding ownership before deleting those owned
   resources. Retain private evidence before removing disposable storage. Namespace deletion does
   not delete existing external claims; their retention/cleanup remains with their owner.

Missing durable ownership,
incomplete provisioning, or failed application admission remains a refusal. Kubernetes application
and capacity evidence requires an admitted run and the existing write, storage, clinical, frame and
authority oracles.

### Restore a cold synthetic fixture

Migration statements use `migrationStatementTimeoutMs` (1–600,000 ms; core's default is
60,000 ms). The provision Job's deadline is `provisionDeadlineSeconds` (default 900).

`/dev/shm` for PostgreSQL is 1,024 MiB plus max(1, `max_parallel_maintenance_workers`) ×
`maintenance_work_mem` when the effective settings name `maintenance_work_mem` (PostgreSQL's
default of 2 workers when the count is not named).

For a storage-backed run, keep the four PVCs used by PostgreSQL, Vault, the provision Job
and the primer Job together with the matching `ns-config-*`, `ns-credentials-*`,
`ns-postgres-password`, `ns-ca` and `ns-vault-tls` Secrets. The primer Job makes one bulk
provisioning call per 100 tenants with a bootstrap block and writes the roster from the
responses; it makes no DATA API call. Its claim contains private client credentials in
`tenants.json`. The optional top-level `primerConcurrency` input (batch calls in flight)
defaults to 4.

Quiesce every workload that can write these claims, terminate its Pods, then render
`fixture.snapshots(namespace, snapshotClass, sourceClaims, snapshotNames)` from
[`fixture.libsonnet`](lib/ns/fixture.libsonnet). Each map has the keys `postgres`, `vault`,
`provisionState` and `primerResults`. Wait for all four VolumeSnapshots to report
`status.readyToUse: true` before resuming the source. Keep the matching Secrets under the
same access controls for the lifetime of the fixture.

In the same namespace, render
`fixture.claims(namespace, 'VolumeSnapshot', snapshotNames, targetNames, sizes, storageClass)`
with fresh PVC names and the source capacities. A driver that supports direct PVC clones
can instead use `'PersistentVolumeClaim'` with the cold source PVC names. Wait for binding
according to the StorageClass, then run the ordinary provision Job and role startup with
`storage: {mode: 'existing-claim', claims: targetNames}` and the original Secrets. Start
with the same PostgreSQL major version and Vault storage configuration.
Recreate a completed provision Job for this run. Keep the completed primer results
as the workload driver's inputs.

A VolumeSnapshot and a claim's `dataSource` are namespaced. To restore into a fresh
namespace, record each ready snapshot's `status.snapshotHandle` from its
VolumeSnapshotContent and set that content's `deletionPolicy` to `Retain` before the source
namespace is deleted. In the new namespace, create the original Secrets, then render
`fixture.imported(namespace, driver, snapshotClass, handles, snapshotNames, labels)`: one
cluster-scoped VolumeSnapshotContent (`Retain`) and one VolumeSnapshot per part. Then render
`fixture.claims(...)` from those snapshot names. Delete the run's contents by label with the
namespace; the provider snapshots remain until the fixture owner deletes them. The provision
Job's `vault-kubernetes-auth` step rebinds the Vault Kubernetes auth role when the copied
record names another namespace. `fixture.volumes(...)` renders the empty claims for the run
that seeds a fixture.

### Cold whole-deployment backup and restore

`scripts/cold-backup.js` runs the procedure above for a whole deployment, with the contract of the
Compose drills `operator/drills/backup.sh` and `restore-deployment.sh`. Both commands take the
operator's private binding inputs (`storage: {mode: 'existing-claim', claims: {postgres, vault,
provisionState}}`) and an explicit `NS_KUBE_CONTEXT`.

```bash
NS_KUBE_CONTEXT=<ctx> scripts/cold-backup.js backup <inputs.json> <new-absolute-directory> <snapshot-class>
NS_KUBE_CONTEXT=<ctx> scripts/cold-backup.js restore <backup-directory> <inputs.json>
```

Before `backup`, stop the deployment: scale every Deployment and StatefulSet to zero, suspend the
CronJobs and wait for their Pods to end. `backup` refuses otherwise
(`BACKUP_REQUIRES_STOPPED_DEPLOYMENT`). It snapshots the three claims as one unit, sets their
contents to `Retain`, reads the PostgreSQL major version and data-checksum setting with a short
read-only Pod, and writes the deployment Secrets (`ns-config-*`, `ns-credentials-*`,
`ns-postgres-password`, `ns-ca`, `ns-vault-tls`, `ns-signing-secret`; not `ns-vault-unseal`, which a restore re-derives) and `manifest.json`
(commits, images, snapshot handles and sizes, file digests and the manifest's own digest) into a
new 0700 directory. That directory is as sensitive as the deployment. The primer results are not
part of a deployment backup.

`restore` takes an empty namespace owned by the inputs' run id, the same source commit, image
deploy commit and images, and an unedited backup. Run it after creating the Namespace and before
applying anything else. It creates the Secrets, the `Retain` contents, the VolumeSnapshots and the
claims, waits for the claims to bind and starts nothing. Then apply the binding as usual: the
provision Job unseals Vault, migrates and rebinds Vault Kubernetes auth; the roles start after it.
Every tenant returns to the backup instant. A Secret other than the backup's (for example another
`ns-signing-secret`) leaves token issuance failing (`SIGNING_KEY_MISMATCH`, answered as 503).

To retire a backup, set the contents named in its manifest (`snapshots.parts.*.content`) to
`deletionPolicy: Delete` and delete them. A restored namespace's own contents are `Retain`, so
deleting that namespace and its contents never deletes the backup.

Only use this path with operator-approved storage allocation. Existing-capacity disposable
runs seed and prime through the run controller on each run. The binding never installs a CSI
controller or creates snapshots during ordinary startup.
