# Synthetic multitenant deployment credentials

This is an opt-in, one-host demonstration with synthetic tenants. Its application
roles run separately and use a fixed private Unix-socket participant manifest.
The deployment is not production admission, a capacity measurement or an OIDC
implementation. Source parser checks do not establish effective native SQL grants.

## Provisioning and restart

Credentials exist before the first start (decision `provisioning-secrets-in`). `prepare.js`
seeds one PostgreSQL password per login and the Vault token ids into the private
state's `credentials/` directory (`credentials.js`, hex values, 0600). `render.js` writes every
role document from them; `bootstrap.js` creates the logins (`CREATE ROLE ... LOGIN PASSWORD`) and
the Vault tokens (with the seeded ids) from the same files. Nothing reads a credential back out of a
container.

`node deploy/multitenant/bootstrap.js` is a **one-shot provisioning step** that Compose runs on
every `up` before any role starts. It requires:

- `NS_COMPOSE_BOOTSTRAP=1`, `NS_BOOTSTRAP_OUTPUT=/state`, and the exact image
  `NS_SOURCE_COMMIT` (40 hexadecimal characters).
- `NS_POSTGRES_PASSWORD_FILE` pointing to the private administrator password, or
  an explicitly supplied `NS_BOOTSTRAP_POSTGRES_URL`. The dedicated database is
  `nightscout_compose_test`; other database names refuse.
- `VAULT_ADDR=https://vault:8200` and `NODE_EXTRA_CA_CERTS=/run/ns-ca/ca.crt`.
- `NS_CREDENTIALS_DIR` (default `/run/ns-credentials`) naming the seeded credentials.

The command initializes/unseals the demo Vault with one share/one threshold, runs core's
`migrate up` (schema, NOLOGIN group and owner roles, grants and policies, all in core's
`migrations/postgres/`), creates one login per group role with the seeded password and grants it
membership in that group role and nothing else, and creates the scoped Transit policies and tokens
with the seeded ids. Tenants are provisioned later through admin.
Single-share unseal custody is a local demonstration convenience, not a production
Vault recovery policy. Bootstrap is the only service with the administrator
password, Vault initialization material and writable `/state` root.

A successful completion marker is tied to the exact application source. A restart
of the same image only unseals Vault; it does not replay migrations, reset rows or replace
credentials. Source drift refuses. A partial bootstrap also
refuses: inspect the failure and recreate only this demonstration's resources via
the deployment's explicit teardown, rather than adopting partial schemas.
Serving starts only after the one-shot bootstrap completes successfully. Runtime
startup remains read-only with respect to role/schema/grant preparation.

## Capability inventory

Every grant is on a NOLOGIN group role, written in core's `migrations/postgres/0008_grants.sql`.
The deployment only creates logins and grants each one membership in its group role (core contracts
C3(7), C6(3)). Every login is NOSUPERUSER, NOBYPASSRLS, NOCREATEDB, NOCREATEROLE and NOREPLICATION,
owns no application object and is a member of exactly one role. The login names are fixed in one
place, `config.js` `LOGINS`; group role `nightscout_<kind>` for login kind `<kind>`.

| Login | Group role | Mounted in | Use |
|---|---|---|---|
| `ns_api` | `nightscout_api` | API (every API connection setting) | Supported clinical mutations, current authority reads, readiness, alarm state |
| `ns_realtime` | `nightscout_realtime` | realtime | Completed-output and clock reads; reserved connection slots |
| `ns_evaluator` | `nightscout_evaluator` | evaluator | Clinical reads, its checkpoint, outbox and suppression state; reserved connection slots |
| `ns_tenant_admin` | `nightscout_tenant_admin` | tenant-admin | Owner subject management and authority reads; no clinical writes |
| `ns_admin` | `nightscout_admin` | admin | Provisioning, ownership, connector sources, restore-authority revocation |
| `ns_ui` | `nightscout_ui` | UI | Registry reads for the tenant aliases it presents |
| `ns_operator` | `nightscout_operator` | ops only | Lifecycle capture, logical restore and restore control; `pg_read_all_stats` |
| `ns_vcpool` | `nightscout_vcpool` | vcpool only | The virtual-cohort pool |
| `ns_migration` | `nightscout_migration` | core's `nightscout load` (admin's child) only | Legacy-move loads into a tenant's load window |
| `ns_seal_operator` | `nightscout_seal_operator` | devicestatus-seal only | Device-status reads and a tenant's lifecycle window (generation fence); folds sealed days |
| `ns_seal_owner` | `nightscout_seal_owner` | devicestatus-seal only | `BYPASSRLS` group role that may `SET ROLE nightscout_devicestatus_owner`; core's seal job does so for the day-partition DDL |

The seal owner is the one named exception (core C6(3) "device-status seal job"): its group role
bypasses row-level security and reaches the device-status table owner. No other login reaches an
owner role, and only the seal service (Compose) or CronJob (Kubernetes) holds either seal
credential. `provisioning.integration.test.js` checks every login's attributes and membership and
what each can and cannot do.

| Other credential | Mounted in | Capability |
|---|---|---|
| Bootstrap PostgreSQL administrator | bootstrap only | Runs `migrate up` and creates logins; never runtime serving. Needs no superuser: CREATEROLE, BYPASSRLS, CREATE on the database and ADMIN on `pg_use_reserved_connections` and `pg_read_all_stats` |
| Vault root/unseal material | bootstrap only | Demo initialization/unseal, scoped key/policy/token creation |
| Vault tokens | API, tenant-admin (decrypt), admin provisioning (create `tenant-data-*`, encrypt; delete the key when a tenant's deletion is confirmed) | Only the per-tenant `data` key on the `nightscout_transit` mount; no Transit sign, HMAC or verify path and no root authority |
| Deployment signing secret (`signing-secret`, `NS_SIGNING_SECRET_FILE`) | API, admin, tenant-admin | Every tenant token-signing key (data, management, human-data, human-management) is derived from it in process; a leak affects every tenant, so recovery is rotating it and invalidating outstanding tokens. Seeded once as `<credentials>/signing-secret` (not Vault material; Vault holds no copy). Compose renders it into the three role documents; Kubernetes makes it the one Secret `ns-signing-secret`. A fixture carries it: the Compose state directory holds the seed, and a Kubernetes restore re-creates the seed run's Secrets, this one among them |
| nginx/UI | neither gets database or Vault credentials | Public routing and presentation only |

The maintenance operator's restore authority is per deployment: it is admitted for every tenant
except one whose authority for that role the admin API has revoked
(`PUT /v1/tenants/{id}/restore-authority/{role}`, core C6(5)).

The object owners are NOLOGIN. Ordered collections use tenant-local forced-RLS counter rows,
column-level INSERT and invoker triggers. API cannot explicitly assign insertion ordinals. Only the
operator group role receives that capability and counter deletion.

## Files and transport boundaries

`/state/<role>/` (one file per connection setting and token) belongs to runtime UID/GID
1000 by default (`NS_RUNTIME_UID`/`NS_RUNTIME_GID` override it). Directories are
0700 and private files 0600. Mount only one role directory read-only at
`/run/ns-config`; never mount the whole generated state tree into a runtime role.
API additionally needs its read-only evaluator metadata and admission documents;
realtime needs its admission document. Those documents reference credentials but
contain no evaluator outbox/suppression password in the API directory.

The UI gets only `/state/ui/config.json` (version 2: the name of its registry login secret and a refresh
interval; no tenant list, theme, stable tenant IDs, credentials or connection addresses) and its registry login
file `ns_ui_registry_pg`. `/state/ops` contains
private per-tenant demo tokens and the operator configuration. Do not commit or
publish generated files or copy them into the image.

Bootstrap initialization material stays in the bootstrap-only private directory
`/state/bootstrap`; this Compose file runs bootstrap as UID/GID `1000:1000`.
TLS runtime mounts contain only the CA certificate; the Vault server alone receives
its private TLS key. Private sockets under `/run/ns-ipc` require a real 0700
same-UID directory; socket files use the product transport's private permissions.
A configured participant endpoint is not a substitute for filesystem isolation.

A restore waits on no serving role (core C6(5)): the persisted suspended window
holds tenant A closed until the restore activates it or an operator resumes it.
Advisory locks and the generation fence order writers that go through Nightscout;
they do not authenticate or exclude arbitrary raw clients holding a stolen
database credential. The demo
must not expose PostgreSQL, Vault, private control sockets or administrator
credentials through nginx.

## Login and credential lifetime

Generated `ops/tenants.json` contains valid synthetic legacy subject tokens for
the actual existing browser/data protocol. These raw tokens are exchanged using
the existing `GET /api/v2/authorization/request/:accessToken` endpoint. Its
response has `token`, `iat`, `exp`, `sub` and `permissionGroups`; the issued JWT
is the API3 Bearer credential. The demo exchanges separately for each operation
and tenant, preserving current-authority refusal without a credential cache or
an alternate carrier. Exchange URLs contain credentials and stay out of logs.
Management tokens are independently
signed under per-tenant management keys, purpose/audience bound and expire after
ten minutes. These are operator-issued demonstration credentials; no provider
login, human renewal or implicit management grant is claimed.

Tenant-scoped Vault tokens have a 24-hour demo TTL and are not renewable. Recreate
the disposable demo after expiry; a restart does not silently replace them.
A production deployment needs its selected secret-provider authentication and
renewal contract. Browser and OIDC/login UI design is documented separately.

## Verification boundary

`node --test deploy/multitenant/bootstrap.test.js` checks explicit bootstrap intent, database
scope, HTTPS, private output and refused overwrite. `provisioning.integration.test.js` runs the
provisioning against a real PostgreSQL as a non-superuser installer and checks each login.

Vault HTTPS, actual component startup, browser presentation and tenant-local restore require the
joined Compose acceptance run. No source-only check promotes those boundaries.

## Local data-token activation

The canonical registry API selects `localDataAuthentication: "node"` with its
explicit existing issuer and audience. Fresh provisioning installs one-way root
verifiers and the public key of the tenant's derived data-signing key (kid `data-1`; the private
key is derived in process and never stored). Provisioning's bootstrap block
creates the lab subjects in the tenant's provisioning transaction and prepares their verifiers
from the root secret it holds; the primer makes no root-administration call. The API has SELECT
on the legacy key table; it has no key mutation grant. Owner subject management
uses the tenant-admin login and a decrypt-only Vault token.
Its existing secret and legacy-authority pools each have maximum four connections
(eight additional possible connections per tenant-admin process, independent of
tenant count).

Existing tenants need exclusive preparation before this selection can serve them.
The private consumer uses the current committed `prepare-local-auth.withMaintenance`
application port. It audits/decrypts the immutable root reference and closes its
reader pools before maintenance admission. A changed reference refuses under the
exclusive lock. The controller owns drain, branded authority, COMMIT, invalidation
and reactivation. A failed or uncertain operation does not reopen the tenant here.
The root buffer is erased on completion or failure. No credential material is
printed. Ordinary data, socket, status and root authentication use the selected local
verifier; the HS256 token profile is retired.

For a canonical, already provisioned synthetic fixture, use the existing ops
service and the explicit tenant UUID from its private configuration:

```bash
docker compose --profile ops run --rm --no-deps demo \
  node -r ./deploy/multitenant/load-env.js \
  deploy/multitenant/prepare-local-auth.js "$tenant"
```

It prepares verifiers only. Tenant token-signing keys (data, management, human-data,
human-management) are derived in process by the issuing roles from the deployment
signing secret (`NS_SIGNING_SECRET_FILE`, decision `deployment-signing-secret`); no
private signing key is stored in PostgreSQL or Vault, and there is no per-tenant key to
install or rotate here. Direct SQL fixture subject insertion must prepare verifiers
through this consumer or the real management API before use.

Native activation,
rotation, restart and restore evidence belongs to the joined application campaign.
