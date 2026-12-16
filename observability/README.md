# Observability

Alert rules for a multitenant deployment: `alerts/multitenant.rules.yml` (23 rules over the metrics core
exports with `NS_METRICS=true`, plus `postgres_exporter`, kubelet/cAdvisor and `up` basics), with
`alerts/multitenant.rules.test.yml` (promtool unit tests that fire and stay quiet) and `alerts/names-check.js`
(every `nightscout_*` and `nodejs_*` name an alert reads exists in a core tree). Run
`NS_TEST_CORE=<core tree with node_modules> alerts/run-tests.sh`; without `NS_TEST_CORE` the name check is
reported as skipped. Each alert's `runbook` annotation names a section of the alignment repository's
`docs/30-design/tenancy/operations-runbook.md` or `contracts.md`, or this repository's binding README.

Checked against core `79a96ca3a` (2026-12-15). Labels carry no tenant identifiers, credentials or clinical values.
The rules assume the scrape layout of `bindings/kubernetes/lib/ns/lab-metrics.libsonnet` (`job="roles"` with
`workload`, `job="postgres"`); the heap, PostgreSQL CPU and volume rules also need the operator's kubelet/cAdvisor
scrape, which the lab config does not include. Change the matchers if your Prometheus labels differ. In
`existing-claim` storage mode the PostgreSQL claim is the operator's, not `data-postgres-0`: change the volume
rule's claim matcher to it.

## Thresholds and the contract numbers

Alerts are operator signals; none is a capacity-run gate. A threshold that carries a decided number:

| contract number | alert | threshold |
|---|---|---|
| C5(1) clinical deadline, 120 s from acceptance | `NightscoutEvaluatorCompletionLagClinical`, `NightscoutEvaluatorPendingOldest`, `NightscoutRealtimePendingOldest` | p99 completion lag, oldest pending evaluator input, oldest unpublished realtime notice, each above 120 s (critical) |
| C5(2) tier T1 at planned peak, p95 ≤ 2 s; C5(3) sizes a slice's CPU for it | `NightscoutEvaluatorCompletionLagHigh`, `NightscoutRealtimeFrameLagHigh` | p95 above 2 s for 10 min (warning: add slices at a planned restart) |
| C5(3) memory: live heap after a major GC ≤ two thirds of the heap ceiling | `NightscoutHeapAboveSizingMargin` | lowest heap used over 30 min above half the container limit (the binding's heap ceiling is 0.75 × the limit) |
| C5(3) PostgreSQL node: CPU ≤ 0.8 of the node's vCPU | `PostgresCpuAbovePlanningMargin` | PostgreSQL container CPU over the node's cores above 0.8 for 30 min |
| C5(6) PostgreSQL volume alert at 70 % used | `PostgresVolumeUsageHigh` | above 0.70 for 15 min |

Every other threshold (pending tenants 500, refusals 0.1/s, event loop 90 %, clock offset 2 s, connections 85 %,
replica lag 30 s, transactions 300 s) is a starting point with no decided number behind it: tune it against the
first operator deployment.

C5(3) signals with no operator alert, and why:

- **The upload-to-frame stage of T1.** Core exports the realtime part only (`nightscout_realtime_frame_lag_seconds`:
  completed output known to frame sent). The whole stage is measured by the capacity harness, not by a core metric.
- **The realtime priming bound (20 s + N × c_full ≤ 90 s).** No core metric reports priming time; a slice reports
  ready at its settle window or at the 90 s bound, whichever is first, so readiness cannot show a miss. It stays a
  campaign measurement (C5(3) restart limit).

During a planned realtime rolling restart the realtime alerts can fire for the slice that is restarting; see
`operator/runbooks/realtime-rolling-restart.md`.

Still to write: dashboards, alerts for failed renewals and node disk pressure, backup and restore outcomes.
