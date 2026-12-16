# Vault (Kubernetes binding)

*Operator-facing. Rehearsed 2026-12-15 on kind (two nodes, core `79a96ca3a`, app image
`rq9-app-79a96ca3a-d6428e4`, deploy branch `claude/deploy-readiness-20261215`, 500 synthetic tenants); the role Agents
and the fallback rehearsed 2026-12-16 on kind (one node, the same core and image, branch
`claude/vault-sidecar-20261216`, 3 to 8 synthetic tenants). A step
marked **rehearsed** ran there once; **read-derived** comes from reading the source and has not been run. A
deployment with real data rehearses these on its own Vault, custody and backups before relying on them.*

Nightscout is a secondary display. Some steps below stop new sites from being created, or end a site for good.
Tell the people affected before you start, and tell anyone who relies on a site's alarms to rely on their CGM's or
pump's own display and alarms while it is unavailable.

## What Vault holds and who uses it

- One Transit key per tenant, `nightscout_transit/keys/tenant-data-<tenant>` (aes256-gcm96), which encrypts that
  tenant's stored secrets. Rehearsed: 500 tenants, 500 keys. The deployment signing secret is not in Vault (it is
  the Secret `ns-signing-secret`).
- **Every role that calls Vault** (api; admin, policy `nightscout_provisioner`: create, rotate, delete tenant keys,
  encrypt; tenant-admin, policy `nightscout_owner-credentials`; vcpool when on, policy `nightscout_vcpool`: decrypt
  only) logs in with Kubernetes auth through its own Vault Agent sidecar, as its own service account (`ns-cohort`,
  `ns-admin`, `ns-tenant-admin`, `ns-vcpool`) into its own Kubernetes auth role (`nightscout_vault_agent`,
  `nightscout_vault_agent_admin`, `..._tenant_admin`, `..._vcpool`) that carries only that role's policy. The Agent
  renews its token (1 h) and logs in again before the 24 h maximum (`vaultAgent` inputs); the role reads the token
  from the Agent's sink at every Vault call. Nothing for the operator to do. Measured on kind 2026-12-16 with a
  60 s TTL and a 150 s maximum, the fixed-id tokens below cut to 60 s at the start: each role's Agent logged in again
  every 150 s; provisioning and a tenant-admin subject create succeeded at 125 s and 337 s, and vcpool's connector
  decrypts at 294 s, all with the role's own Agent policy. The previous binding (no Agent for these roles) refused all
  three in the same check (`docs/operator-readiness.md`, "Vault token expiry").
- The provision Job still creates a **fixed-id token** per role (24 h TTL, renewable, not periodic) and leaves its id in
  the role's Secret (`ns-config-admin` and `ns-config-tenant-admin` key `vault-token`, `ns-config-vcpool` key
  `vcpool-token`). The roles no longer read it; it is the manual fallback below.
- Serving tenants (reads, uploads, token and credential checks) does not call Vault (read-derived; see
  [host-and-dependency-replacement.md](host-and-dependency-replacement.md)).

## Unseal

Automatic: the `unseal` sidecar. See [host-and-dependency-replacement.md](host-and-dependency-replacement.md#kubernetes-binding)
(rehearsed on kind 2026-12-06: vault-0 deleted, unsealed again with no operator step; on the paid 3k run of
2026-12-14, vault-0 delete to unsealed took 40.9 s, measured).

## When a role's Vault token stops working

What it looks like (rehearsed on kind, the fixed-id token expired): provisioning is refused with
`TENANT_PROVISION_VAULT_REFUSED` and creates nothing; a tenant-admin subject create answers 503
`SUBJECT_ADMIN_STORE_UNAVAILABLE`; vcpool logs `upstream refusal setup:SECRETS_PROVIDER_REFUSED` and pulls nothing.
Read-derived: tenant deletion stops at its key-destruction step and secret entry is refused. Existing tenants keep
serving.

With the Agent this happens only when the Agent cannot log in: Vault sealed or unreachable, the role's Kubernetes auth
role missing (a provision Job that has not run since this binding was applied), or a service account changed. Look at
the role Pod's `vault-agent` container log first, then:

1. **Re-run the provision Job.** It rewrites every role's Agent policy and Kubernetes auth role (step
   `vault-kubernetes-auth`) and recreates a missing fixed-id token. Rehearsed: 8-9 s.

   ```bash
   kubectl -n <ns> delete job provision
   kubectl -n <ns> apply -f <the rendered provision Job>      # or re-apply the whole environment
   kubectl -n <ns> wait --for=condition=complete job/provision --timeout=900s
   ```

2. **Fallback: point the role at its fixed-id token.** If the Agent still cannot log in, run the role on the token the
   provision Job made, then go back once the Agent works. The token lasts 24 h from the provision run that recreated
   it; the provision Job does not touch a token that still exists, so re-running it does **not** extend a live token.
   Renew it before it expires with a Vault token that may (`vault token renew <id>`, read-derived; each renewal gives
   another 24 h up to the mount's maximum lease, 768 h by default). Never print or log the ids.

   ```bash
   kubectl -n <ns> set env deployment/admin -c admin NS_VAULT_TOKEN_FILE=/run/ns-config/vault-token
   # tenant-admin: deployment/tenant-admin -c tenant-admin, the same path; vcpool: statefulset/vcpool -c vcpool,
   # NS_VAULT_TOKEN_FILE=/run/ns-config/vcpool-token
   # ... re-run provision (step 1) if the token has expired ...
   kubectl -n <ns> set env deployment/admin -c admin NS_VAULT_TOKEN_FILE=/run/ns-vault/token   # back on the Agent
   ```

   Rehearsed for admin on kind (2026-12-16): on the expired fixed-id token provisioning was refused; after the
   provision re-run (8 s, `existing-demo-unsealed`, the token's TTL back to 86,394 s) it succeeded; back on the Agent
   sink it succeeded again. A re-apply of the environment restores the rendered setting.

**Applying this binding to a deployment that ran the previous one:** delete the provision Job before the apply (it
is immutable), so the apply re-runs it and binds the new roles. Rehearsed on kind: provision complete 9 s after the
apply (`vault-agent-rebound`), admin, tenant-admin and vcpool rolled out at 13 s with no restarts, and provisioning and
a tenant-admin subject create succeeded although the old fixed-id tokens had expired 15 minutes earlier. Until the
provision Job has run, the new Pods wait at their Agent's startup probe (read-derived).

**Rotation to a new fixed-id token is not supported.** `scripts/secrets.sh` refuses to replace an existing Secret and
the bootstrap keeps an existing token. To withdraw a fixed-id token that may have leaked, revoke it in Vault: the roles
read the Agent's token, so nothing stops (read-derived), and re-running provision brings the same id back. A true
rotation needs a reseed, which today means a new deployment. An Agent token is withdrawn by revoking it; the Agent logs
in again with a new one.

## Other secrets

| secret | rotation | label |
|---|---|---|
| a tenant's Transit key | `vault write -f nightscout_transit/keys/tenant-data-<tenant>/rotate`. New encryptions use the new version; older versions still decrypt (`min_decryption_version` stays 1) | rehearsed: version 1 → 2, `min_decryption_version` 1; the effect on stored ciphertext is read-derived (Transit semantics) |
| a tenant's token-signing version | admin `POST /v1/tenants/<tenant>/signing-version`: tokens and sessions signed under the old version stop verifying at once; new issuance uses the new one. No Vault call. Every client of that tenant must sign in again: tell its users | rehearsed: `signingVersion` 1 → 2 |
| the deployment signing secret (`ns-signing-secret`) | not supported. Every tenant's stored public keys derive from it; a different value fails token issuance for every tenant (`SIGNING_KEY_MISMATCH`, answered as 503) | measured 2026-12-02 (local `HANDOFF-K8S-COLD-BACKUP-20261202.md`) |
| PostgreSQL login passwords | not supported: the bootstrap never changes an existing login's password and `secrets.sh` refuses to replace a Secret | read-derived |
| Vault unseal key and root token | not supported by the binding: `vault-unseal-custody` copies the key from `provision-state` at every apply, so a Vault rekey would have to update `provision-state` too | read-derived |

## Key destruction on tenant deletion

A confirmed deletion cannot be undone (decision `tenant-deletion-irreversible`). Take any export the deployment's
owner wants **before** the request; once the key is destroyed no export of that tenant's secrets can be read.

1. Tell the site's users: from the request on, the site shows nothing and computes no alarms.
2. Request: admin `POST /v1/tenants/<tenant>/deletions` with an `Idempotency-Key` header (it becomes the request
   id). The site pauses; the request can be cancelled (`.../cancel`) until it is confirmed.
3. Confirm: `POST /v1/tenants/<tenant>/deletions/<request>/confirm`. Poll `GET .../deletions/<request>` until
   `phase` is `executed` and `erased` is true.
4. Remove the registry entry: `DELETE /v1/tenants/<tenant>`. The id is never provisioned again.

Rehearsed (one synthetic tenant with no clinical history): request 201 `requested`; confirm 202 `executing`;
`executed`, `erased: true` 0.3 s after the request; its Transit key was gone (`No value found`; 501 keys → 500);
of the 27 tables that held its rows before, 17 held none afterwards, and what remained were the registry,
activity and lifecycle audit rows; the removal answered `removed` and the registry shows `state: removed`.

A whole-deployment restore from a cold backup taken before the deletion brings the tenant back with its key: the
deletion is irreversible within the running deployment, not against an older backup (read-derived: the backup
holds both the rows and the Vault data of that instant). Retire backups according to the deployment owner's
policy on deleted tenants.

## Restore Vault together with PostgreSQL

Vault and PostgreSQL are restored together or not at all: the database names keys only Vault holds, and the Vault
claim must match `provision-state` (which holds the unseal key and root token). The cold backup takes the three
claims and the deployment Secrets as one unit: `bindings/kubernetes/scripts/cold-backup.js`, procedure in
[backup-and-restore.md](backup-and-restore.md#e-kubernetes). Rehearsed on kind with
`../drills/k8s-backup-restore.sh` (2026-12-15): Vault came back unsealed with the restored claims, and the
admin token from the restored Secrets provisioned a new tenant (that rehearsal ran the previous binding, without the
admin Agent). After the restore, the provision Job unseals Vault, re-derives `ns-vault-unseal`, migrates and rebinds
every role's Kubernetes auth role to the new namespace; the Agents then log in (read-derived for admin, tenant-admin and
vcpool on a restored deployment). The same provision run recreates an expired fixed-id token for the fallback.

Do not:

- start a fresh Vault beside a restored database (every tenant's secrets become unreadable; on Compose the
  bootstrap refuses, `BOOTSTRAP_VAULT_STATE_CHANGED`, rehearsed 2026-11-12);
- restore the Vault claim without the `provision-state` claim from the same backup (Vault stays sealed: see
  [host-and-dependency-replacement.md](host-and-dependency-replacement.md#kubernetes-binding));
- restore with another `ns-signing-secret` than the backup's (`SIGNING_KEY_MISMATCH`).
