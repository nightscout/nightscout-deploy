# Synthetic multitenant deployment credentials

This is an opt-in, one-host demonstration with synthetic tenants. Its application
roles run separately and use a fixed private Unix-socket participant manifest.
The deployment is not production admission, a capacity measurement or an OIDC
implementation. Source parser checks do not establish effective native SQL grants.

## Provisioning and restart

Credentials exist before the first start (decision `provisioning-secrets-in`). `prepare.js`
seeds one PostgreSQL password per deployment role and the Vault token ids into the private
state's `credentials/` directory (`credentials.js`, hex values, 0600). `render.js` writes every
role document from them; `bootstrap.js` creates the roles (`CREATE ROLE ... PASSWORD`) and the
Vault tokens (with the seeded ids) from the same files. Nothing reads a credential back out of a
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

The command initializes/unseals the demo Vault with one share/one threshold,
creates fresh restricted PostgreSQL logins with the seeded passwords and a separate NOLOGIN object owner,
executes the actual reviewed catalogue migrations, grants exact capabilities,
creates the scoped Transit policies and tokens with the seeded ids. Tenants are provisioned later through admin.
Single-share unseal custody is a local demonstration convenience, not a production
Vault recovery policy. Bootstrap is the only service with the administrator
password, Vault initialization material and writable `/state` root.

A successful completion marker is tied to the exact application source. A restart
of the same image only unseals Vault; it does not replay migrations, change grants,
reset rows or replace credentials. Source drift refuses. A partial bootstrap also
refuses: inspect the failure and recreate only this demonstration's resources via
the deployment's explicit teardown, rather than adopting partial schemas.
Serving starts only after the one-shot bootstrap completes successfully. Runtime
startup remains read-only with respect to role/schema/grant preparation.

## Capability inventory

All login roles are NOSUPERUSER, NOBYPASSRLS, NOCREATEDB, NOCREATEROLE and
NOREPLICATION. They do not own application objects and cannot create schemas.
The source-generated SQL in `config.js` is the exact grant plan; no runtime role
inherits the object owner or bootstrap administrator.

One exception is named, not general: the device-status seal job's two logins (`seal.js`, core C6(3) "device-status
seal job"). The seal owner (`<prefix>_seal_owner`) is a LOGIN member of the table-owner role with `BYPASSRLS`, used only
for the device-status day-partition DDL; the seal operator (`<prefix>_seal_operator`) is an ordinary tenant-bound login.
Neither is a layout role; no serving role and not the migration login is a member of the owner role; and only the seal
service (Compose) or CronJob (Kubernetes) holds either credential. `seal.integration.test.js` pins both.

| Credential | Mounted in | Capability |
|---|---|---|
| Bootstrap PostgreSQL administrator | bootstrap only | Explicit fresh schema/role/migration preparation; never runtime serving |
| Vault root/unseal material | bootstrap only | Demo initialization/unseal, scoped key/policy/token creation |
| API data | API | Supported clinical mutations; current authority reads; required secrets persistence |
| Readiness | API | Selected migration ledger reads; no application mutation |
| Seal owner | devicestatus-seal only | Member of the table-owner role (all of its tables, as owner); `BYPASSRLS`; day-partition DDL and its reads; nothing else |
| Seal operator | devicestatus-seal only | Device-status serving grants and a tenant's lifecycle window read (generation fence); folds sealed days |
| Alarm state | API | Narrow suppression writes/current authority reads and notification-state reads |
| Realtime reader | realtime | Clinical/clock reads and its own checkpoint-column updates |
| Evaluator reader | evaluator | Clinical/clock reads and its own checkpoint-column updates |
| Feed hint listener | realtime/evaluator | PostgreSQL LISTEN only; no table, private function or replication grants |
| Notification outbox | evaluator | Exact durable request/head/state columns; no clinical mutation |
| Suppression reader | evaluator | Suppression reads; no suppression or clinical writes |
| Owner writer | tenant-admin | Subject metadata/role links/audit and owner-fence columns; no clinical writes |
| Owner authority reader | tenant-admin | Current management access and authorization reads |
| Lifetime identity, distinct per process | corresponding API/realtime/evaluator/tenant-admin | Lifecycle operation registration/finish columns and own-backend birth function only; no clinical mutation |
| Maintenance operator | ops only | Lifecycle capture reads, clinical logical-restore writes/counters, forward clock advancement and restore control; `pg_read_all_stats` for actual backend-birth census |
| Vault tokens | API, tenant-admin (decrypt), admin provisioning (create `tenant-data-*`, encrypt) | Only the per-tenant `data` Transit key; no Transit sign, HMAC or verify path and no root authority |
| Deployment signing secret (`signing-secret`, `NS_SIGNING_SECRET_FILE`) | API, admin, tenant-admin | Every tenant token-signing key (data, management, human-data, human-management) is derived from it in process; a leak affects every tenant, so recovery is rotating it and invalidating outstanding tokens. Seeded once as `<credentials>/signing-secret` (not Vault material; Vault holds no copy). Compose renders it into the three role documents; Kubernetes makes it the one Secret `ns-signing-secret`. A fixture carries it: the Compose state directory holds the seed, and a Kubernetes restore re-creates the seed run's Secrets, this one among them |
| nginx/UI | neither gets database or Vault credentials | Public routing and presentation only |

Each lower identity receives only lifecycle window/operation/ledger reads, so all
actual database handles can participate in the maintenance protocol. Lifetime
credentials are independent of those lower handles and cannot mutate application
data. The maintenance operator's restore authority is per deployment: it is
admitted for every tenant except one whose authority for that role the admin API
has revoked (`PUT /v1/tenants/{id}/restore-authority/{role}`, core C6(5)).

The object owner is NOLOGIN and owns each schema, table and trigger function.
Ordered collections use tenant-local forced-RLS counter rows, column-level INSERT
and invoker triggers. API cannot explicitly assign insertion ordinals. Only the
maintenance restore profile receives that capability and counter deletion.

## Files and transport boundaries

`/state/<role>/{env.json,config.json,operation.json}` belongs to runtime UID/GID
1000 by default (`NS_RUNTIME_UID`/`NS_RUNTIME_GID` override it). Directories are
0700 and private files 0600. Mount only one role directory read-only at
`/run/ns-config`; never mount the whole generated state tree into a runtime role.
API additionally needs its read-only evaluator metadata and admission documents;
realtime needs its admission document. Those documents reference credentials but
contain no evaluator outbox/suppression password in the API directory.

The UI gets only `/state/ui/config.json`: aliases and presentation theme, with
no stable tenant IDs, credentials or connection addresses. `/state/ops` contains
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

`node deploy/multitenant/bootstrap.test.js` executes actual product parsers and
participant manifests using synthetic files and distinct credential references.
It refuses an omitted API notification namespace, then restores the full manifest
and passes. It also checks private output/refused overwrite, explicit bootstrap
intent, database scope, HTTPS and separated capability bundles.

Native bootstrap, effective PostgreSQL grants, Vault HTTPS, actual component
startup, browser presentation and tenant-local restore require the joined Compose
acceptance run. No source-only check promotes those boundaries.

## Local data-token activation

The canonical registry API selects `localDataAuthentication: "node"` with its
explicit existing issuer and audience. Fresh provisioning installs one-way root
verifiers and the public key of the tenant's derived data-signing key (kid `data-1`; the private
key is derived in process and never stored). Provisioning's bootstrap block
creates the lab subjects in the tenant's provisioning transaction and prepares their verifiers
from the root secret it holds; the primer makes no root-administration call. The API has SELECT
on the legacy key table; it has no key mutation grant. Owner subject management
uses a separate `owner_credentials` SQL identity and a decrypt-only Vault token.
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
