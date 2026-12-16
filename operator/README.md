# Operator tooling

*Operator-facing. Status: the Compose runbooks and drills are rehearsed on the synthetic single-host
Compose binding (`bindings/compose/multitenant`, core `debcc2c7`, 2026-11-12; measurements in the alignment
workspace record `reports/tenancy/recovery-drills-2026-11-12/README.md`), with the sentences that no longer
match the candidate core `79a96ca3a` corrected on 2026-12-15. The Kubernetes procedures are listed in
[`runbooks/README.md`](runbooks/README.md#kubernetes-procedures) with their own labels. None of this is a
production admission of any deployment.*

| part | state | holds |
|---|---|---|
| [`runbooks/`](runbooks/README.md) | rehearsed on synthetic state | recovery procedures: backup and restore, interrupted bootstrap and source change, a role dying mid-operation, a lost acknowledgement, host and dependency replacement, and the conditions where the operator must stop |
| [`drills/`](drills/README.md) | runnable | the rehearsal of each runbook on a disposable Compose project, with its controls |
| operator CLI | not started | a command-line client for core's operator API: provision, suspend, resume, export, delete, restore, bind, rename and revoke aliases, rotate. The client has no authority of its own; core admits or refuses every request. |
