# Route edge (legacy move reference)

Applies the controller's route desired state per hostname. Small and replaceable: a provider edge
implements the same contract on its own front end.

Contract: `GET <controller internal listener>/v1/migration/routes` returns
`{ generation, routes: [ { hostname, active: "legacy"|"multitenant", legacy_upstream, tenant } ] }`.

- Polls and applies a generation whole (a malformed, duplicated or not-newer generation is ignored).
- Lookups answer from memory; requests never call the controller.
- `multitenant` routes to `NS_ROUTE_EDGE_MULTITENANT_URL` (the multitenant api Service, or the binding's
  own edge) with the public `Host` unchanged. Caller forwarding headers are dropped and
  `X-Forwarded-For` is set to the socket peer. Start the multitenant roles with this edge's address in
  `TRUST_PROXY` (decision `deployment-ingress-peer-list-trust`).
- `legacy` routes to that hostname's `legacy_upstream`.
- A hostname whose target changed has its open connections (requests, socket.io upgrades) closed;
  other hostnames are untouched. Clients reconnect to the new side.
- When the controller is unreachable or answers badly, the last applied generation keeps serving.
- An unknown hostname answers 404.

Run: `NS_ROUTE_EDGE_CONTROLLER_URL=... NS_ROUTE_EDGE_MULTITENANT_URL=... node edge/route-edge/main.js`
(optional `NS_ROUTE_EDGE_PORT`, `NS_ROUTE_EDGE_POLL_MS`, `NS_ROUTE_EDGE_CONTROLLER_TOKEN`). TLS terminates in
front of it, as with the binding's nginx. Test: `node --test edge/route-edge/route-edge.test.js`.
