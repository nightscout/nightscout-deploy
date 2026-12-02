# A reply never arrived

*Operator-facing. Rehearsed 2026-11-12 on the synthetic Compose binding; see the status line and the
stop conditions in [README.md](README.md).*

A lost reply means you do not know whether the work happened. The rule is the same every time:
**read first, then decide; never send the request again just to see.**

| request whose reply was lost | read | then (rehearsed unless marked) |
|---|---|---|
| ownership change (add, transfer, recover an owner) | list the owners | If the change is there, you are done. Sending the identical request again is refused (`OWNERSHIP_CONFLICT`) and applies nothing twice, because each request names the owner set it expects. If the change is not there, send it again |
| provisioning (one tenant or a batch) | the registry: is each tenant there and `active`? | Tenants that are there were admitted and their root secret was in the lost reply; it is not issued again (stop condition 4). Retry the same request and the same identifiers: the tenant id is the idempotency key, so the retry completes, creates only the tenants that are not there and saves the others from their data JWT. A primer that was killed leaves its lock; the retry takes it over after about 10 seconds |
| export | the artifacts directory | No artifact with a new digest: run it again |
| the database's reply to a commit inside a restore (`..._OUTCOME_UNCERTAIN`) | window and audit | Stop condition 3. Read-derived; not rehearsed |
| the reply to the final reopening of a restore (`LIFECYCLE_RESTORE_ACTIVATION_OUTCOME_UNCERTAIN`) | window | It may already be `active`. If it is, the restore finished; verify state and history as in [backup-and-restore.md](backup-and-restore.md). If it is `suspended`, stop condition 1. Read-derived; not rehearsed |

Why a restore is never simply repeated: the first attempt may have committed the restored rows. Read
the window and the restore audit first; a tenant held closed is reopened by `inspect` and `resume`
([README.md](README.md#a-tenant-held-closed-by-an-interrupted-restore)). A restore does not wait for
any serving role to answer: it advances the tenant's generation when it closes the tenant, and each
role drops what it cached when it sees that generation (core C6(5)).

Drills: `drill-operation-death.sh ownership-lost-acknowledgement`,
`drill-operation-death.sh provision-lost-acknowledgement`.
