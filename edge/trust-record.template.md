# Deployment trust record (template)

Filled by the deployment operator before admission; reviewed once for the reference deployment.
Describe credentials by location, never by value. Probes are run, not asserted.

| item | value for this deployment | evidence |
|---|---|---|
| Edge peers trusted for Host/forwarded headers and `TRUST_PROXY` (the roles' list: the binding edge's address) | | spoof probe result, date |
| Peers in front of the binding edge whose `X-Forwarded-Host`/`-Proto` it passes (`NS_EDGE_TRUSTED_PEERS`, `edge.trustedPeers`; none by default) | | the address the edge sees for each, measured; spoof probe from an unlisted peer (headers cleared), date |
| TLS termination and CA | | certificate chain check, date |
| Secrets provider, authentication method, renewal, unseal custody | | service-login probe, outage probe |
| Identity provider, issuer, audience | | OIDC kit result |
| Core commit and image digests | | rendered plan |
| Provider packages and versions | | kit results |
| Backup location, restore rehearsed on | | restore record |
| Known gaps and accepted deferrals | | decision reference |
