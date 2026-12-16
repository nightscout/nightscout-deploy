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

## State after this lane

Filled in by the commits that close each row; see the sections below.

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
