# Edge

Holds one template: [`trust-record.template.md`](trust-record.template.md), which a deployment fills
before admission. Will also hold the reference nginx for the Compose and Kubernetes bindings and the
probes that run against a live edge (spoofed headers, Host conflict, unknown host, socket upgrade,
client IP). Not started beyond the template; the Compose binding carries its own nginx.

Rules the reference will encode: the public Host is preserved; caller forwarded and selector headers
are stripped and the edge sets its own; an unknown host is refused before any tenant context exists;
management, operator and database endpoints have no public route.

Forwarded headers (decision `deployment-ingress-peer-list-trust`, encoded in the bindings' nginx since
2026-12-17): `X-Forwarded-Host` and `X-Forwarded-Proto` pass to api and realtime only from the edge's own
trusted peers (Compose `NS_EDGE_TRUSTED_PEERS`, Kubernetes `edge.trustedPeers`; empty by default); from
any other peer they are cleared, and `Forwarded`, `X-Forwarded-For` and the selector headers are cleared
for every peer. The roles use them for the public origin (the realtime origin check, the OIDC login
origin), never to select the tenant: behind an operator's lookup chain that rewrites `Host` to an internal
name, the tenant resolves from that name and multitenant keeps no copy of public names except a tenant's
chosen OIDC name. Spoof probe: send both headers from a peer that is not listed and see the roles answer
as if none was sent (`bindings/compose/two-hop-edge`, route `direct-fwd`).
