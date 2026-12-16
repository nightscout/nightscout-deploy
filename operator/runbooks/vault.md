# Vault (Kubernetes binding)

*Operator-facing. Rehearsed 2026-12-15 on kind (two nodes, core `79a96ca3a`, app image
`rq9-app-79a96ca3a-d6428e4`, deploy branch `claude/deploy-readiness-20261215`, 500 synthetic tenants). A step
marked **rehearsed** ran there once; **read-derived** comes from reading the source and has not been run. A
deployment with real data rehearses these on its own Vault, custody and backups before relying on them.*

Nightscout is a secondary display. Some steps below stop new sites from being created, or end a site for good.
Tell the people affected before you start, and tell anyone who relies on a site's alarms to rely on their CGM's or
pump's own display and alarms while it is unavailable.

## What Vault holds and who uses it

- One Transit key per tenant, `nightscout_transit/keys/tenant-data-<tenant>` (aes256-gcm96), which encrypts that
  tenant's stored secrets. Rehearsed: 500 tenants, 500 keys. The deployment signing secret is not in Vault (it is
  the Secret `ns-signing-secret`).
- **api** logs in with Kubernetes auth through its Vault Agent sidecar: a 1 h token, renewed by the Agent and
  replaced by a new login before its 24 h maximum (`vaultAgent` inputs). Nothing for the operator to do.
- **admin** (policy `nightscout_provisioner`: create, rotate, delete tenant keys; encrypt) and **tenant-admin**
  (policy `nightscout_owner-credentials`) read a fixed token id from their Secrets (`ns-config-admin`,
  `ns-config-tenant-admin`, key `vault-token`), created by the provision Job. Rehearsed (token lookup): each has a
  24 h TTL (`creation_ttl` 86,400 s), renewable, not periodic. Read-derived: core does not renew it and the binding
  runs the provision Job only at apply, so **24 hours after the last provision run these tokens expire**.
  The opt-in vcpool role's decrypt-only token is created the same way (read-derived), so connectors stop
  pulling at the same point; the re-issue below covers it too.
- Serving tenants (reads, uploads, token and credential checks) does not call Vault (read-derived; see
  [host-and-dependency-replacement.md](host-and-dependency-replacement.md)).

## Unseal

Automatic: the `unseal` sidecar. See [host-and-dependency-replacement.md](host-and-dependency-replacement.md#kubernetes-binding)
(rehearsed on kind 2026-12-06: vault-0 deleted, unsealed again with no operator step; on the paid 3k run of
2026-12-14, vault-0 delete to unsealed took 40.9 s, measured).

## The admin and tenant-admin tokens

What an expired or revoked token looks like (rehearsed, revocation standing in for expiry): provisioning is
refused with `TENANT_PROVISION_VAULT_REFUSED` and creates nothing. Read-derived: tenant deletion stops at its
key-destruction step, secret entry is refused, and tenant-admin's owner-credential operations are refused.
Existing tenants keep serving.

**Re-issue (after expiry or revocation).** Re-run the provision Job. Its bootstrap recreates a role token that
no longer exists, with the same id and a new 24 h TTL, so admin and tenant-admin use it at their next call
without a restart (they read the token file at every call).

```bash
kubectl -n <ns> delete job provision
kubectl -n <ns> apply -f <the rendered provision Job>      # or re-apply the whole environment
kubectl -n <ns> wait --for=condition=complete job/provision --timeout=900s
```

Rehearsed: the re-run took 7.6 s, logged `existing-demo-unsealed`, the token's TTL was back to about 86,400 s, and
the next provisioning call succeeded (501 tenants). The bootstrap does not touch a token that still exists, so
re-running provision does **not** extend a live token.

**Keep them alive (until the binding renews them itself).** Renew both tokens before they expire, at least
daily, with a Vault token that may renew them: `vault token renew <id>` (read-derived; standard Vault, each renewal
gives another 24 h up to the mount's maximum lease, 768 h by default, after which re-issue as above). Never print or
log the ids.

**Rotation to a new id is not supported.** `scripts/secrets.sh` refuses to replace an existing Secret and the
bootstrap keeps an existing token. To replace a token id that may have leaked: revoke it in Vault (the role's Vault
calls fail from then on), then re-issue as above (the same id comes back, which closes nothing). A true rotation
needs a reseed, which today means a new deployment. This is an open gap, recorded in `docs/operator-readiness.md`.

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
admin token from the restored Secrets provisioned a new tenant. After the restore, the provision Job unseals Vault,
re-derives `ns-vault-unseal`, migrates and rebinds Kubernetes auth to the new namespace; then re-issue the admin and
tenant-admin tokens if the backup is more than 24 hours old (the same provision run does it).

Do not:

- start a fresh Vault beside a restored database (every tenant's secrets become unreadable; on Compose the
  bootstrap refuses, `BOOTSTRAP_VAULT_STATE_CHANGED`, rehearsed 2026-11-12);
- restore the Vault claim without the `provision-state` claim from the same backup (Vault stays sealed: see
  [host-and-dependency-replacement.md](host-and-dependency-replacement.md#kubernetes-binding));
- restore with another `ns-signing-secret` than the backup's (`SIGNING_KEY_MISMATCH`).
