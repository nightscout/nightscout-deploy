# Recovery drills

*Contributor- and operator-facing. Each drill rehearses one [runbook](../runbooks/README.md) on a
disposable synthetic Compose project and prints one JSON line per step with what was observed and
what the runbook says should be observed. Synthetic tenants and records only. Measurements from the
2026-11-12 run are in the alignment workspace record `reports/tenancy/recovery-drills-2026-11-12/README.md`.*

## Setup

A prepared deployment of `bindings/compose/multitenant` over a core checkout
(`tools/compose-overlay.sh`, then `node prepare.js --port <port> --state <private directory>`), and
an application image whose labels match the prepared source and deployment revisions.

```bash
export NS_DRILL_CORE=/absolute/core/worktree          # the prepared overlay
export NS_DRILL_PROJECT=recovery-drills-<something>   # any other prefix is refused
export NS_DRILL_IMAGE=<image>                         # labels must match the prepared revisions
# only on a host whose Docker address pools are exhausted:
# export NS_DRILL_BACKEND_SUBNET=<cidr> NS_DRILL_EDGE_SUBNET=<cidr>
operator/drills/stack.sh up
operator/drills/run-all.sh /absolute/new/private/directory
operator/drills/stack.sh destroy --confirm-project "$NS_DRILL_PROJECT"
```

`stack.sh` addresses exactly one Compose project and removes volumes only through `destroy` with the
project named again. The drills set state directories aside (`<state>.aside-*`, `.lost-*`,
`.partial-*`, `.refused-*`) and never delete them; remove them yourself when you are done. The
backup directories hold synthetic data and the synthetic deployment's credentials.

## Drills

| drill | runbook | ends with |
|---|---|---|
| `drill-tenant-restore.sh` | backup-and-restore B | tenant open |
| `drill-host-replacement.sh <backup-dir> [--control tampered-archive\|keys-omitted]` | backup-and-restore C and D, host replacement | deployment healthy, restored from the new backup |
| `drill-whole-deployment-recovery.sh <backup-dir>` | stop conditions 1 and 2, backup-and-restore D | deployment healthy at the backup instant |
| `drill-restore-interruption.sh operator-death-in-transaction\|operator-death-after-data-commit` | role death | **tenant A held closed** |
| `drill-restore-resume.sh <the same two modes>` | role death | runs the interruption, then `inspect` and `resume`: tenant open |
| `drill-operation-death.sh export\|ownership-admin-death\|ownership-lost-acknowledgement` | role death, lost acknowledgement | deployment healthy |
| `drill-operation-death.sh provision-admin-death\|provision-lost-acknowledgement` | role death, lost acknowledgement | tenants admitted without root custody (stop condition 4) |
| `drill-dependency-restart.sh api-death\|vault-restart\|postgres-restart` | host and dependency replacement | deployment healthy |
| `drill-dependency-restart.sh postgres-outage` (`NS_DRILL_OUTAGE_SECONDS`, default 60: the bound on waiting for each role's own health check to fail; a role withdraws after three consecutive failed datastore probes, measured 29 s for tenant-admin in Compose on 2026-12-02 because each failed probe waits on an unresolvable host) | host and dependency replacement | deployment healthy; only the evaluator restarts, at most once (owner-lock loss; its boot then waits for PostgreSQL); needs a core whose boot waits for PostgreSQL |
| `drill-interrupted-bootstrap.sh source-change` | interrupted upgrade | deployment unchanged |
| `drill-interrupted-bootstrap.sh interrupted` | interrupted upgrade | needs its own prepared, never bootstrapped deployment; ends recreated and bootstrapped |

Exit 0: every step matched. Exit 1: a step differed. Exit 2: the fault did not land where the drill
needs it (`inconclusive`); run it again.

## Controls

A drill that cannot fail proves nothing, so each has a way to break the thing it checks.

| property | control | what goes red |
|---|---|---|
| tenant restore changes state and history | built in: both verifications run before the restore | `DRILL_STATE_MISMATCH`, `DRILL_HISTORY_MISMATCH` |
| an altered artifact is not restored | built in: content changed; stored under another digest | `LIFECYCLE_ARTIFACT_DIGEST`, tenant stays open |
| an interrupted restore holds the tenant closed | `NS_DRILL_SKIP_FAULT=1 drill-restore-interruption.sh <mode>` | the held-closed steps (the restore completes instead) |
| a backup is restored only when intact | `--control tampered-archive` | `RESTORE_ARCHIVE_DIGEST_MISMATCH`, nothing created |
| data is never started without its keys | `--control keys-omitted` | `BOOTSTRAP_VAULT_STATE_CHANGED`, no role starts |
| the census sees a change | built in: census after one new write | differs from the backup census |
| the Kubernetes restore returns the backed-up state | run the census of `k8s-backup-restore.sh` again after one new write (done once by hand, 2026-12-15) | 26 of 73 census lines differ |
| the recovery step is what brings service back | `NS_DRILL_SKIP_RECOVERY=1 drill-dependency-restart.sh <mode>` | the final admitted/restore steps |
| the resume is what reopens the tenant | `NS_DRILL_SKIP_RESUME=1 drill-restore-resume.sh <mode>` | the window, admission and state steps after the resume |
| the roles' own recovery is what brings service back after PostgreSQL | `drill-dependency-restart.sh postgres-restart` on an image built from a core without in-place recovery | `api-health-check-passes` is not the measure there (it passes while tenants are refused); `a-admitted` and the steps after it go red |
| a partial bootstrap is not adopted | built in: start marker set aside | `BOOTSTRAP_OBJECTS_ALREADY_EXIST` |
| the tooling touches only a drill project | `node --test operator/drills/guards.test.js`; remove a guard in a copy and point `NS_DRILL_GUARD_DIR` at it | the matching guard test |

## Kubernetes cold backup and restore

`k8s-backup-restore.sh` runs the whole-deployment recovery of the Kubernetes binding end to end on one running
deployment: it stops the writers, takes a census (row count of every table in schema `nightscout` and registry rows
by state) and disk figures, stops the stores, backs up with `bindings/kubernetes/scripts/cold-backup.js`, deletes the
namespace, restores it, applies the binding again (without the primer), waits for the provision Job and every role,
reads the whole of PGDATA once, takes the census again and compares. Every step is timed (`timings.json`). It
destroys the deployment's namespace after the backup succeeds, so it asks for `--accept-loss-since-backup`.

```bash
NS_KUBE_CONTEXT=<ctx> operator/drills/k8s-backup-restore.sh <binding-inputs.json> <new-absolute-work-directory> \
  <snapshot-class> --accept-loss-since-backup
```

The inputs are the deployment's own (`storage: {mode: 'existing-claim', claims: {postgres, vault, provisionState}}`).
The work directory holds the backup, which is as sensitive as the deployment. Tell the deployment's users first.

**Rehearsed on kind, 2026-12-15** (two nodes; CSI hostpath driver with snapshots; core `79a96ca3a`, app image
`rq9-app-79a96ca3a-d6428e4`; 500 synthetic tenants (one deleted, one more provisioned, one signing rotation) and
1,200 synthetic entries over 100 tenants; database 27.3 MB, PGDATA 85 MB). Measured, n = 1; kind shares the
workstation's CPU and disk, so the times say the procedure works, not how long a provider takes:

| step | seconds |
|---|---|
| stop writers, census, stop stores | 32.5 |
| backup (three snapshots, Secrets, manifest) | 18.1 |
| delete the namespace | 12.6 |
| restore (Secrets, contents, claims bound) | 4.6 |
| apply to provision complete (unseal, migrate check, auth rebind: `existing-demo-unsealed`) | 18.4 |
| provision complete to every role ready | 9.3 |
| **restore start to every role ready** | **32.4** |
| first read of PGDATA (85.9 MB) | 0.2 |

The census was identical (73 entries). After the restore: 100 of 100 tenants read their 12 restored entries
through the edge (200); 20 of 20 tokens used on another tenant's host were refused (401); the tenant deleted before
the backup stayed removed (404; registry `removed`); a new tenant was provisioned (201), so the restored Vault and the
admin token from the restored Secrets worked. Red control: after that provisioning a census differs from the backup's
in 26 of its 73 lines (`access_keys`, `tenant_registry` and others). The first two attempts stopped before any backup with
nothing deleted: a controller's `status.replicas` lagged its Pods (`BACKUP_REQUIRES_STOPPED_DEPLOYMENT`), now waited
for.

The earlier provider rehearsal of `cold-backup.js` (prepaid DigitalOcean cluster, 200 tenants, core `0aac025d4`,
2026-12-02; local `HANDOFF-K8S-COLD-BACKUP-20261202.md`) took 8.1 s to snapshot, 20.0 s to restore the claims and
138.5 s from restore to every role ready, with hand-driven gaps.

**On a provider, 2026-12-16** (paid 3k shape on DigitalOcean, `do-block-storage`; fresh restore of the 3k fixture,
39.9 M documents, database 15.6 GB, PGDATA 24.2 GB; n = 1): stop and census 45.3 s, backup 27.3 s (snapshots ready in
8.4 s), namespace delete 12.0 s, restore 18.2 s, provision 23.0 s, roles 13.6 s; **restore start to every role ready
54.9 s**; first read of PGDATA 151.1 s; census identical (72 entries); own reads 100/100, cross-tenant 401 20/20, new
tenant 201. Details, disk samples and cost in `docs/operator-readiness.md`. The registry pull secret is not part of
the backup; re-create it after the namespace when the nodes do not hold the images.

## Files

`stack.sh` (Compose wrapper), `lib.sh` (helpers), `precheck.sh`, `census.sh`, `backup.sh`,
`restore-deployment.sh`, `recover-from-backup.sh` (the operator tools the runbooks name), `k8s-backup-restore.sh`
(the Kubernetes whole-deployment drill),
`container/drill.cjs` and `container/ownership.cjs` (drivers mounted read-only into the binding's
private operator and lab-client services; they call the shipping `restore.js`, `demo.js` and
`prime.js` unchanged and add only phase holds), `guards.test.js`, `run-all.sh`.

The drills read the lifecycle tables as the database administrator, for inspection only. A tenant is
reopened and an operation record is cleared only through the shipping operator command
(`restore.js inspect|resume`), never by a statement written here.
