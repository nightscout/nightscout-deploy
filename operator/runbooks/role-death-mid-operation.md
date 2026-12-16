# A process died in the middle of an operation

*Operator-facing. Rehearsed 2026-11-12 on the synthetic Compose binding; see the status line and the
stop conditions in [README.md](README.md).*

First read the persisted state ([README.md](README.md)). The table says what each death leaves and
what you may do. "Retry" always means the same request with the same identifiers.

| what died, during what | what it leaves (rehearsed) | you may | you must not |
|---|---|---|---|
| the export process, during an export | no artifact; tenant open | run the export again | rename a `.tenant-partial-*` directory into place |
| the admin service, during a provisioning batch | each tenant is either fully admitted or absent; none half-made. Tenants committed before the death have **no root secret or data token in anyone's hands** | restart admin; retry the same batch: the missing tenants are created and their credentials returned; the retry completes: the ones already admitted are answered `existing` and saved from their data JWT | re-provision under the same identifier expecting a new credential; none is issued. Stop condition 4 |
| the admin service, before an ownership change reached it | the request fails; the owner set is unchanged | restart admin; retry | |
| a serving role (API, realtime, evaluator, tenant-admin), during a tenant restore | nothing for the restore: it does not wait on serving roles, completes and reopens the tenant (observed 2026-12-02 with realtime killed, and with realtime paused, while the restore was held) | restart the role; it reads the tenant's new generation and drops what it had cached | |
| the restore operator, inside the data transaction | tenant **held closed**; restored rows not committed (audit `suspended`) | `inspect` and `resume` ([README.md](README.md#a-tenant-held-closed-by-an-interrupted-restore)): `before-data` | run the restore again (refused, `LIFECYCLE_RESTORE_ALREADY_SUSPENDED`); reopen by hand |
| the restore operator, after the data commit | tenant **held closed**; restored rows **are** committed (audit `restored`) | `inspect` and `resume`: `data-replaced`. The restore advanced the tenant's generation when it closed the tenant; each role drops what it cached when it sees that generation | as above |
| the API role, with requests in flight | the tenant serves again once the role restarts; the requests in flight were rolled back | restart the role; a tenant-local restore drains in-flight transactions | none needed |

## After any role death

Serving roles restart on their own (Compose `restart: on-failure`; Kubernetes restarts the container).
Steps 2 to 4 apply either way: an automatic restart brings the process back, not the tenant that a
restore had closed.

1. If the role did not come back (a lab with `NS_COMPOSE_RESTART=no`, or it keeps exiting), start it
   (`stack.sh compose up -d --wait <role>`) and read its log.
2. For every tenant: read the window.
3. A tenant that is `active` is serving. A tenant-local restore suspends the tenant and waits for
   in-flight transactions, and a killed role's transactions are already gone (decision
   `restore-suspend-drain-replace`).
4. A tenant that is `suspended` is at stop condition 1: follow [README.md](README.md#a-tenant-held-closed-by-an-interrupted-restore). The other tenants keep
   working (rehearsed in every mode: another tenant completes a write while the first is held, and after).

## While a tenant is held closed

Its users see nothing from this site. Tell them so, and to use their CGM's or pump's own display and
alarms. Then make the stop-condition decision in [README.md](README.md); do not let it sit.

Drills: `drill-operation-death.sh` (export, provisioning, ownership), `drill-restore-interruption.sh`
(the two restore-operator deaths).
