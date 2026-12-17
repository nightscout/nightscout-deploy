# Two-hop edge lab

Runs the real multitenant roles of the Compose binding behind **two chained lookups**, as an operator's own front
end places them, and measures what browser and native clients get:

```
client --TLS--> hop 1: TLS terminator --> hop 2: hostname lookup --> binding edge (nginx) --> api, realtime
```

- **Hop 1** (`nginx-tls.conf`) terminates TLS with a lab CA, keeps the public `Host`, adds `X-Forwarded-Proto`,
  `X-Forwarded-Host` and `X-Forwarded-For` as a typical terminator does.
- **Hop 2** (`nginx-lookup.conf`) looks the public hostname up in its own table (`hosts.map`: `one.example.test ->
  t-0001.internal`, `two.example.test -> t-0002.internal`), answers 421 for an unknown name, and forwards. Its four
  listeners are the variants measured: `Host` rewritten to the internal name (the operator pattern) or kept public,
  each with `X-Forwarded-Host` (the public name) and `X-Forwarded-Proto: https` sent or cleared. Hop 1's port selects
  the listener: 8443 rewrite, 8445 rewrite with forwarded headers, 8444 keep, 8446 keep with forwarded headers.
- **The binding** is `bindings/compose/multitenant` at this commit, overlaid on the core commit given, prepared with
  pinned subnets (`TWO_HOP_BACKEND_SUBNET`, `TWO_HOP_EDGE_SUBNET`, default `10.217.17.0/24` and `10.217.18.0/24`) so
  hop 2 has a fixed address (`.250` of the edge subnet), and with `NS_EDGE_TRUSTED_PEERS` set by `TWO_HOP_EDGE_TRUST`:
  `lookup` (default: hop 2 is the edge's one trusted peer, so the `-fwd` routes deliver `X-Forwarded-Host`/`-Proto`
  to api and realtime), `none` (no trusted peer: the edge clears them, as it did for the first run), `edge-subnet` (a
  red control: every peer on the edge network is trusted, the probe's direct client included). Trust and subnets are
  prepared once per core commit; `clean` before changing them.

Two synthetic tenants:

| tenant | registered hosts | stands for |
|---|---|---|
| one | `t-0001.internal` only | a site behind an operator's lookup chain: multitenant keeps no copy of public names |
| two | `two.example.test` only | a direct deployment; its internal name `t-0002.internal` is registered nowhere |

So the routes give the three cases: **(a)** rewrite, tenant one (internal name registered); **(b)** rewrite, tenant
two (internal name not registered: tenant resolution refuses); **(c)** keep, tenant two (public `Host` kept, public
name registered). Keep with tenant one is refused for the same reason as (b). The `direct` route (one hop, HTTP,
`Host` = the registered name) is a diagnostic: it shows what the roles do without the TLS hop. The `direct-fwd`
route is the spoof control: the same client, which is not the edge's trusted peer, adds `X-Forwarded-Host` (the
other tenant's public name) and `X-Forwarded-Proto: https`; the edge must clear them, so every row is expected as on
`direct` (on the pile a role that received the header would refuse with `TENANT_PROXY_UNTRUSTED`).

## Clients

| client | headers |
|---|---|
| `native` | no `Origin`, no `Sec-Fetch-*` |
| `browser-sfs` | `Origin: https://<public name>`, `Sec-Fetch-Site: same-origin` (a current browser on the site's own page) |
| `browser-plain` | `Origin: https://<public name>`, no `Sec-Fetch-*` (an older browser) |
| `same-site` | `Origin: https://www.example.test`, `Sec-Fetch-Site: same-site` |
| `cross-origin` | `Origin: https://unrelated.example.test`, `Sec-Fetch-Site: cross-site` |
| `cross-no-origin` | no `Origin`, `Sec-Fetch-Site: cross-site` |

For each route, tenant and client: a REST read (`GET /api/v1/entries.json`), a REST write (`POST /api/v1/entries`),
and a Socket.IO session on **polling** and on **websocket** (pure websocket, no upgrade): Engine.IO handshake,
namespace connect, `authorize` and its acknowledgement, the first `dataUpdate`, and one **live update** (an entry
written through the binding edge must arrive as a `dataUpdate` on the socket). REST uses the tenant's access token
(`?token=`); sockets authorize with the data JWT, as the stock web client does after its token exchange. The client
is `probe.js`, a minimal Engine.IO v4 / Socket.IO v5 client on the app image's own `ws`, so every header is set
exactly; it is not `socket.io-client`.

## Run

Docker with Compose v2, Node.js 22 or later, OpenSSL and `jq`, on the workstation (a targeted lab). One command,
against an exact core commit:

```bash
bindings/compose/two-hop-edge/two-hop.sh run <core commit, 40 hex> [label]
bindings/compose/two-hop-edge/two-hop.sh clean <core commit> [images]    # containers, volumes, state, overlay
```

`run` = `setup` (core worktree overlaid with this binding, prepare, build the image `two-hop-demo:<core>-<deploy>`,
lab CA) + `up` (binding roles, the two tenants, the hops) + `probe`. A second probe against a running stack is
`two-hop.sh probe <commit> <label>` (about 70 s, 61 s of it waiting for realtime's minute log; the whole `run` took
about 2.5 minutes on the workstation with the image cached). Private state and credentials go to `TWO_HOP_HOME`; evidence
(no credentials, no tokens, no sids) to `TWO_HOP_OUT/<core>/<label>/`. Do not edit `two-hop.sh` while it runs: bash
reads it as it goes.

## Reading the verdict

`verdict.txt` has one row per route, tenant, client and kind, the measured outcome, and two expectations:

- **pile**: the realtime origin check before the 2026-12-17 ruling (`lib/server/realtime/protocol.js` `origin()`: the
  `Origin` must equal the socket's own scheme and `Host`; no `Origin` passes).
- **ruling**: multitenant realtime applies single-site `lib/server/socket-origin.js` with the deployment's
  `TRUST_PROXY` peers: from a trusted peer, `X-Forwarded-Host` and `X-Forwarded-Proto` give the public origin the
  browser `Origin` must match; `Sec-Fetch-Site: same-origin` is accepted; `same-site` and `cross-site` are refused;
  no `Origin` is a native client unless `Sec-Fetch-Site` names another site. Forwarded headers never select the
  tenant (behind a chain that rewrites `Host`, the tenant resolves from the internal name). With the edge trusting
  hop 2, `browser-plain` on the `-fwd` routes is expected to work.

With `TWO_HOP_EDGE_TRUST` other than `none`, the **pile** expectation for the `-fwd` routes is every row refused: the
headers reach the roles, and the pile's resolver refuses any `X-Forwarded-Host` in `direct-alias` mode.

Every route whose `Host` does not resolve is expected refused under both. REST from another page is recorded, not
judged (a token-bearing request is not an ambient-authority request). An authorized socket that receives no live
update fails its row. The exit status and the last line follow `TWO_HOP_EXPECT` (default `ruling`): **RED on the
current pile is the expected state** until the origin fix lands; GREEN under `ruling` is the fix's gate.

Measured cells read: `ok 200`; `NO 404 TENANT_REFUSED`; `NO handshake 403 4 Forbidden` (Engine.IO refused the
handshake: on the pile, the origin check or tenant admission); `NO handshake 400 Forbidden` (the same refusal on a
websocket upgrade); `NO authorize <code>`; `ok +update +live`.

Alongside: `results.json` (every row with handshake, connect and acknowledgement detail), `hop1-tls.log` and
`hop2-lookup.log` (host, path without query, status), `realtime-refusals.txt` (realtime's once-a-minute log of handshake
refusal and disconnect codes) and `forwarded.txt`.

## Forwarded headers and the roles

`forwarded.txt` sends `X-Forwarded-Host` and `X-Forwarded-Proto` straight to api and realtime on the backend network.

- The binding's edge passes them from its trusted peers only (`NS_EDGE_TRUSTED_PEERS`, nginx `geo
  $edge_trusted_peer`, since 2026-12-17; before, it cleared them for every peer, so the first run's `-fwd` and plain
  routes measured the same). The fixed-realtime-worker socket edge routes by `Host` and forwards them unchanged
  (before, it answered 421).
- Once they reach the roles, the pile refuses them: core's registry resolver in `direct-alias` mode with no trusted-proxy
  predicate refuses any `X-Forwarded-Host` (`lib/tenant-registry/resolver.js`, `TENANT_PROXY_UNTRUSTED`), and with a
  trusted peer `direct-alias` selects the tenant **by** `X-Forwarded-Host`. The ruling needs the opposite: `Host`
  selects, the forwarded headers only describe the public origin (the resolver's `canonical-internal` mode already
  treats a well-formed unknown `X-Forwarded-Host` as non-authoritative metadata).

So the ruling's end state needs the deployment change (done) and a core change (resolution ignores them for
selection; realtime's origin policy reads them from a `TRUST_PROXY` peer), not the realtime origin check alone.

`canonical-internal` mode (the tenant registers its internal name as kind `internal`) cannot be run on the pile
through this binding: admin provisioning takes no resolution mode from the deployment settings, so it refuses an
`internalHost`; realtime's registry resolver is always `direct-alias` with no trusted-peer predicate; the ui and the
socket edge (`ui-registry.js`) resolve in `direct-alias` only; and the primer roster keys a tenant by its first public
host. The lab therefore registers tenant one's internal name as its only alias, as the first run did.

## Limits

- Polling and websocket are measured separately; the stock client's polling-to-websocket upgrade is not.
- The client is not a browser: browser behaviour is the headers in the table, not a browser's own CORS or cookie
  handling. Human-session cookies are not exercised.
- One api, one realtime, one evaluator; the default nginx edge, not the fixed-realtime-worker socket edge.
- Hop 1's certificate is from a lab CA generated per run; nothing here is a production TLS configuration.
