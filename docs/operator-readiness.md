# Operator readiness against the ratified candidate

*Contributor- and operator-facing. Audit of what this repository has, at deploy `d6428e4` (the qualified deploy
commit), for the items the E6 ratification packet lists "before the first operator" (alignment
`docs/30-design/tenancy/exit-ratification-2026-12-14.md` §4) and for its stated limit 7 (§5). Candidate core
`79a96ca3a`; app image `rq9-app-79a96ca3a-d6428e4`. Lane DEPLOY-READINESS, 2026-12-15. Labels: **measured** (run in
this lane or quoted from a run's record) or **read-derived** (from reading source or records).*

## Gap audit at `d6428e4`

| item | exists at `d6428e4` | stale against the candidate | missing | closes by |
|---|---|---|---|---|
| Metrics and alerts at the C5(3) thresholds | 21 Prometheus rules with promtool tests (`observability/alerts/`, `6079b36`; volume alert `3e9d46d`); every `nightscout_*` name they read is in core `79a96ca3a` `lib/metrics/index.js` (read-derived, then checked by `names-check.js`) | header cites core `2dee799c8`; the evaluator and realtime p95 warnings use 30 s and 10 s, from the retired `latency-objectives` decision, not C5(2)/C5(3)'s 2 s; the realtime unpublished-notice warning uses 60 s, which no contract states; the volume alert's runbook anchor does not exist; the README calls every threshold a starting point | an alert for C5(3)'s memory limit (live heap ≤ two thirds of the ceiling) and its PostgreSQL CPU limit (≤ 0.8 of the node's vCPU); a check that rule names exist in core; no core metric for realtime priming time or the whole upload-to-frame stage (core change, out of scope here) | workstation |
| Provisioning throughput | the primer Job provisions the roster in bulk calls of 100 through admin (`primerConcurrency`, default 4); provisioning was timed only as part of campaign start-up, never reported as a rate | none | a tenants-per-minute figure with n stated | kind (this lane); the operator's figure on its provider later |
| Connector share | the vcpool role (`lib/ns/vcpool.libsonnet`): one replica owns every connector tenant | none | the share of tenants with a connector, which sizes vcpool and its pool | operator only (recorded as an assumption) |
| Provider backup and restore drill | `bindings/kubernetes/scripts/cold-backup.js` (backup and restore of the three claims and the deployment Secrets as one unit) with `check/cold-backup.test.js`; drilled once on the prepaid cluster, 200 tenants, core `0aac025d4`, deploy `8c751c8`, 2026-12-02 (local `HANDOFF-K8S-COLD-BACKUP-20261202.md`: restore-to-Ready 138.5 s) | that drill ran the 25-schema catalogue; the candidate's one schema and group-role logins were never backed up and restored on Kubernetes | a script `operator/drills/` can run against the paid cluster shape (census, stop, backup, restore, census compare, timings, peak disk for C5(6)); a provider run on the candidate | kind rehearsal (this lane); paid run needs the maintainer's approval |
| Vault runbook | unseal: the `unseal` sidecar and its runbook (`operator/runbooks/host-and-dependency-replacement.md`, Kubernetes section; self-unseal PASS on kind 2026-12-06, measured); Compose bootstrap converge recreates a missing role token | none | token and secret rotation; key destruction on tenant deletion; restore of Vault together with PostgreSQL as an operator procedure | kind (this lane) and reading |
| Realtime rolling-restart length (limit 7) | nothing in this repository | none | the procedure, its expected length (850.7 s settle at 3k, measured 2026-12-14; 2,852 s at 10k, measured 2026-12-04) and the caveat that alarms can be late during it | workstation |
| Runbook accuracy (brief item 3) | `operator/runbooks/` (Compose, rehearsed 2026-11-12 on core `debcc2c7`) | sentences that name retired mechanisms; see the runbooks commit | the Kubernetes procedures above | workstation |
| api memory request | `245 + 0.148 MiB per tenant` (`06e0cb6`), on the premise that every api Pod caches every tenant | X-1 removed that cache in core; measured api working set at 3k is 277/312 MiB median/max (2026-12-10) and 314 MiB max (2026-12-14) | a request from the measured figures | workstation |

## State after this lane (branch `claude/deploy-readiness-20261215`)

| item | state | label | where |
|---|---|---|---|
| Metrics and alerts | thresholds carry C5's numbers (120 s; T1 2 s p95; C5(3) heap and PostgreSQL CPU; C5(6) 70 %); the rest are labelled starting points; every `nightscout_*`/`nodejs_*` name checked against core `79a96ca3a` (25 names, 0 failures; red control: two renamed metrics fail). Open: no core metric for realtime priming or the whole upload-to-frame stage (needs core) | promtool tests and name check measured; thresholds' fitness read-derived | `observability/` |
| Provisioning throughput | 500 tenants in 7.6 s in the primer (about 3,900 a minute; the Job took 11.9 s from start to complete, about 2,500 a minute); 4 bulk calls of 100 in flight, kind on the workstation, n = 1. A provider figure comes from the operator | measured (kind) | below |
| Connector share | an operator figure; recorded as an assumption | assumption | below |
| Provider backup and restore drill | script `operator/drills/k8s-backup-restore.sh`, rehearsed once on kind on the candidate; the provider run is a proposal | kind measured; provider not run | `operator/drills/README.md`, proposal below |
| Vault runbook | unseal (existing), the admin and tenant-admin tokens, rotation, key destruction on deletion, restore with PostgreSQL; rehearsed steps labelled | measured where rehearsed, else read-derived | `operator/runbooks/vault.md` |
| Vault token expiry | admin, tenant-admin and vcpool renew through their own Vault Agent; manual renewal kept as the fallback (2026-12-16) | measured on kind | `lib/ns/nightscout.libsonnet`, `ops/vault-kubernetes-auth.js`, section below |
| Realtime rolling restart | procedure, expected length and the late-alarm caveat | lengths measured (paid runs); procedure read-derived | `operator/runbooks/realtime-rolling-restart.md` |
| Runbook accuracy | sentences naming retired mechanisms corrected (list in the lane handoff) | read-derived against core `79a96ca3a` | `operator/runbooks/` |
| api memory request | 288 MiB at every tier (limit 504, heap 378) | figures measured at 3k; flat across tiers read-derived | `bindings/kubernetes/lib/ns/connection-budget.libsonnet` |

## Vault token expiry (closed 2026-12-16)

**Found by DEPLOY-READINESS:** the admin and tenant-admin Vault tokens expired 24 h after the last provision run.
Measured on kind: both tokens have `creation_ttl` 86,400 s, renewable, not periodic; with the admin token revoked
(standing in for expiry) provisioning is refused (`TENANT_PROVISION_VAULT_REFUSED`); re-running the provision Job
re-issues the same id. Read-derived: core does not renew these tokens (no `renew-self` in `lib/`; it reads the token
file at every call, `lib/secrets/vault-token-source.js`), and the binding runs the provision Job only at apply. The
opt-in vcpool role's decrypt-only token is made the same way (`compose/multitenant/vcpool.js`, same `ensureToken`).
Serving tenants is not affected.

**Closed by option (a), the maintainer's choice of 2026-12-16 (no core change):** admin, tenant-admin and vcpool carry
the api's Vault Agent sidecar (`lib/ns/nightscout.libsonnet` `agentSidecar`), each as its own service account bound to
its own Kubernetes auth role with that role's own policy plus token renew and lookup (`ops/vault-kubernetes-auth.js`,
`NS_VAULT_K8S_ROLES`), and each reads the sink through `NS_VAULT_TOKEN_FILE`, which core already reads for all three
(`lib/server/serve/deployment-settings.js` `vault()`). No new input: the token TTLs are the api's `vaultAgent` values.
The render check `check/invariants.js` `vault-agent-token-source` fails a Vault-calling role without its own Agent
(red control: the previous render fails it six times, for admin and tenant-admin).

**Evidence (kind, one node, core `79a96ca3a`, app image `rq9-app-79a96ca3a-d6428e4`, vcpool on, n = 1 per render;
measured).** The same check on each render: renew the admin, tenant-admin and vcpool fixed-id tokens down to a 60 s
TTL, wait 125 s, run admin provisioning (one tenant), a tenant-admin subject create (which decrypts the tenant's
legacy root secret) and wait for vcpool's next connector poll (it decrypts the three connector references), then run
the first two again after the Agent maximum TTL. A Vault audit device recorded which policy made each call.

| | previous render (`12521b3`) | this render, Agent TTL 60 s, maximum 150 s |
|---|---|---|
| fixed-id tokens at 125 s | 403, expired | 403, expired |
| admin provisioning at 125 s | refused, `TENANT_PROVISION_VAULT_REFUSED` (audit: invalid token) | created (audit: `nightscout_vault_agent_admin`) |
| tenant-admin subject create at 125 s | 503 `SUBJECT_ADMIN_STORE_UNAVAILABLE` (audit: invalid token) | 200 (audit: `nightscout_vault_agent_tenant_admin`) |
| vcpool connector poll after 120 s | `setup:SECRETS_PROVIDER_REFUSED` at 186 s | 3 decrypts at 294 s (audit: `nightscout_vault_agent_vcpool`), source reached |
| both actions again | refused at 231 s | succeeded at 337 s |
| Agent logins | none | each role every 150 s (3 or 4 per role in the 6.5 min window), renewals between |

Also measured: applying this render over a running deployment of the previous one (provision Job deleted first)
bound the new roles in 9 s and rolled admin, tenant-admin and vcpool out in 13 s with no restarts; provisioning and a
subject create then succeeded with the old fixed-id tokens expired. The fallback in `operator/runbooks/vault.md`
(admin pointed back at its fixed-id token, provision re-run, back to the sink) worked for admin. Not measured: a
24 h run at the default TTLs, and the Agents on a provider cluster. Lab scripts and outputs: retained evidence
`vault-sidecar-20261216` (local).

**Compose has the same gap and it is not closed here.** The Compose binding's admin, tenant-admin and vcpool read the
same 24 h fixed-id tokens; its opt-in Agent overlay (`bindings/compose/vault-agent/`, AppRole) serves only the api
instances, and the base tree has no Agent at all, so there the api's token is the same kind too (read-derived). Each
`up` re-runs bootstrap, which recreates a token that has expired. Compose is the one-host lab binding; whether it needs
per-role Agents is a separate decision.

## Provisioning throughput (measured once, kind)

Kind cluster of two nodes on the workstation (16 cores shared with everything else), core `79a96ca3a`, app image
`rq9-app-79a96ca3a-d6428e4`, PostgreSQL and Vault on CSI hostpath volumes, evaluator and realtime K 2, api 2 replicas.
The rendered primer Job (`prime.js provision --tenant-count 500 --concurrency 4`: bulk calls of 100 through admin,
each tenant gets its registry rows, credentials and a Vault Transit key) provisioned 500 tenants: **7,606 ms** in the
process (`elapsedMs`), **11.9 s** from unsuspending the Job to its completion (Pod start included). n = 1. That is
about 3,900 tenants a minute in the process and 2,500 a minute for the Job; kind latency figures are not comparable
with a provider's (C5(4)). A single tenant through the same path took 1,109 ms. A provider's figure, and whether
provisioning keeps this rate with live load, come from the operator's own run of the primer or its admin client.

## Connector share (assumption)

The share of tenants that use a connector (vcpool pulls their data from another Nightscout) sizes the vcpool role, one
replica that owns every connector tenant (`lib/ns/vcpool.libsonnet`), and its database pool. No figure exists for a
real operator. Assumed **10 %**, the share the nominal campaigns ran (100 connector tenants of 1,000, alignment
execution log 2026-11-24), until the first operator reports its own; the operator supplies it before vcpool is sized
for production.

## Proposed provider backup and restore drill (needs the maintainer's approval)

**What.** `operator/drills/k8s-backup-restore.sh` against the paid 3k shape on DigitalOcean (snapshot class
`do-block-storage`), on core `79a96ca3a` and app image `rq9-app-79a96ca3a-d6428e4`, after a fresh restore of the 3k
fixture (no capacity load). One run. It measures what kind cannot: snapshot time at about 15 GiB of database (the
2026-12-14 run restored 39,896,096 documents), the first read of a volume made from a snapshot (provider volumes load
lazily), restore-to-ready at 3k, and the PGDATA and WAL samples C5(6) asks the restore drill to record.

**Shape and cost estimate.** The requalification case's shape: 4 app nodes and 1 PostgreSQL node, `g-8vcpu-32gb`,
$0.375 an hour each, so $1.875 an hour (read from `tools/mt-bench/kubernetes/rehearsal-cases/requal-cut-c-20261209.json`
`launch`). Duration, read-derived from the 2026-12-14 run and the kind rehearsal: node pools about 10 min, stores and
provision about 5 min, fixture restore about 53 min (3,177 s measured on 2026-12-14), roles ready about 5 min, the
drill about 30 min (stop and census 2, snapshots 5 to 15, namespace delete 2, claims from snapshots up to 5, provision
and roles 5, first read of about 20 GiB at the 2026-12-02 rate of about 119 MB/s, 3), close about 10 min: about 2 hours.
**Estimate $3.75 to $5.60** (2 to 3 hours of nodes); volumes and snapshots of this size for a few hours add cents. For
comparison the two paid 3k runs on this line closed at upper estimates of $5.42 and $5.55. Proposed ceiling $10,
stopping to report at $8.

**Prerequisites.** The harness restores the fixture into a namespace whose binding inputs use `existing-claim`
storage (as its fixture path does) and hands the drill those inputs; the drill runs from the workstation with
`NS_KUBE_CONTEXT` set to the paid cluster. The capture `rqc3k-ladder-a1` was due to retire at 2026-12-15 21:50:38Z,
so a fresh fixture restore is assumed. The backup's provider snapshots are deleted at the end
(`cold-backup.js` "Retiring a backup") and the cleanup census checks none remain.
