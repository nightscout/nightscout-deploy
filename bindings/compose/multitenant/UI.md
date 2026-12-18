# Browser UI and public ingress

This presentation process renders the repository's actual EJS dashboard, food editor,
profile editor and reports pages. It serves the production webpack artifacts,
startup scripts, static assets, translations and service worker from the same
application image as the API. It imports no test fixture and starts no clinical
server or credential verifier. It opens only its registry login: a metadata resolver
pool and a display-settings reader; it has no clinical or secret read capability.

Run core's `nightscout multitenant ui` (the stock image; the process lives in core `lib/server/serve/ui.js`) with:

- `UI_PUBLIC_CONFIG=/run/ns-config/config.json`: a read-only **public-only** file.
- `UI_HOSTNAME=0.0.0.0`, `UI_PORT=1340`: container-private TCP listener.

Version 2 is the only accepted shape. Any other version, and any other field (a `theme` included),
refuses startup with `UI_STARTUP_REFUSED: UI_REGISTRY_CONFIG_INVALID` (exit 78). The bindings render:

```json
{"version":2,"registry":{"connectionEnv":"NS_UI_REGISTRY_PG","refreshMs":2000}}
```

`maxTenants` and `maxInflight` are optional registry fields. `connectionEnv` names a secret value; no
connection string, provider/module path or tenant list belongs in this public configuration. Core reads it as
every role reads a secret: the variable, `<NAME>_FILE`, or the file `<NS_SECRETS_DIR>/<name lower>` (default
`/run/ns-config`); the bindings render the file `ns_ui_registry_pg` beside `config.json`. The UI connects as
`ns_ui`, a NOSUPERUSER NOBYPASSRLS login and member of `nightscout_ui`, whose grants are the registry lookup and
revision functions (core `migrations/postgres/0008_grants.sql`) and column reads of the tenant's display
settings (core `migrations/postgres/0009_ui_display_settings.sql`; row-level security limits them to the
resolved tenant). Startup refuses a SUPERUSER or BYPASSRLS login. Run `nightscout migrate up` with the same
image before the serving roles start: a role refuses `MIG_STALE` until 0009 is applied.

Each page is rendered with the resolved tenant's own THEME, PALETTE and READINGS, read per page through the
reader and derivation the API uses. A failed read, or a tenant without settings rows, answers 503, never a
default or another tenant's page. Tenant identity and clinical records still come through the existing
API/realtime protocol and its current-authority checks. Rendered pages embed no credentials. The existing
browser credential/token interface remains available; this process adds no OIDC routes.

Connections: each UI replica opens at most two resolver connections and at most two display-settings
connections (`application_name` `nightscout-display-settings`), four in all on the one registry login. Count
them in any per-login `CONNECTION LIMIT` or pooler budget.

Positive aliases and unknown aliases use the product resolver's bounded caches;
revision observation invalidates both without restarting UI. Defaults are 10,000
positive entries, at most 1,024 negative entries, a 2-second revision poll, two SQL
clients and at most 32 in-flight resolutions (configurable 1–256). Resolution beyond
the in-flight bound returns HTTP 503. Invalid, unknown, private/internal and
untrusted forwarded selectors return HTTP 421. Resolver/database refusals return
503 without error details. SIGTERM stops HTTP admission and closes the
component-owned resolver and both database pools.

Focused controls live in core with the process: `tests/serve-ui.test.js`,
`tests/serve-socket-edge.test.js` and `tests/serve-ui-registry.integration.test.js`
(one PostgreSQL, synthetic registry and settings rows, a real UI child that closes its
database sessions on SIGTERM). They do not execute full provisioning, restore census,
browser acceptance or capacity; those remain joined deployment gates.

The enabled page routes are `/`, `/food`, `/profile` and `/report`. Serving their
real HTML does not broaden the API's admitted operations. `/admin`, split frames,
clock pages and tenant-management pages are outside this initial UI mount.

Startup requires all production app, clock, food, profile and reports bundles.
Missing artifacts fail startup. Build the image from the same source checkout;
do not reuse a peer worktree's bundle cache.

## nginx

The supplied configuration listens on container port 8080. Compose publishes only
that port, on loopback by default or an explicitly configured existing private
host interface such as `169.254.1.1`. It does not create host interfaces.

- `/api` and `/api/…` go to `api:1337`.
- `/socket.io/…`, including polling, browser client download and WebSocket
  upgrades for all Socket.IO namespaces, go to `realtime:1339`.
- Page and asset requests go to `ui:1340`.

The public Host is preserved for **direct-alias** tenant resolution. Supplied
forwarded/internal-selector headers are stripped; this configuration does not
establish canonical-ingress trust. Authorization/api-secret headers reach the
API/realtime handlers; those headers and cookies are stripped from UI upstream
requests. Existing browser navigation links may carry a legacy query token to
the UI listener: the page does not reflect it and request logging is disabled.
The unchanged browser reads its own navigation URL and authenticates subsequent
API/socket operations. Public management/operator paths are not
proxied to tenant-admin or the restore controller. Keep those components on
private listeners/networks and mount private Unix sockets only in their actual
participants.

`/healthz` is a private UI container probe and is blocked at nginx. Its success
means the public projection and production bundles loaded, not that API,
realtime, database or tenant restore is healthy. The reference HTTP ingress is
for local synthetic demonstration; production certificate and trusted-edge
configuration retain their own acceptance.

## Focused verification

The page and routing tests run in core (above). In this repository,
`node --test bindings/compose/multitenant/tests/render.test.js` checks the rendered
ui configuration.
