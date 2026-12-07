# Platform upgrades

Platform verification and the tenant floor proofs are retired (decision
`platform-verification-removal`). A role is ready when the migration ledger is current and its
own login cannot bypass row-level security (`/healthz/ready` on the role's private listener).
Floors are written inside the provisioning, restore and migration transactions.

## What every bootstrap does

A fresh seed and every later bootstrap (a repeat `up`, an upgrade, a restored backup or fixture at
another core or deploy commit) run the same steps (`bootstrap.js` `converge`):

- Core's `migrate up` runs once as the installing admin. It applies the numbered files in core's
  `migrations/postgres/` that the ledger does not yet record, each in one transaction with its ledger
  row. The schema, the group roles and every grant and row-security policy are in those files.
- One login per group role the deployment runs is created if missing (`config.js` `LOGINS`) and
  granted membership in that group role and nothing else. An existing login keeps its password and an
  existing Vault token is never reissued, so running roles keep their credentials.
- The trusted-policy check runs (core contract C6(3)).
- The Vault ACL policies are written again; an unchanged body changes nothing.

A second bootstrap at the same commit changes nothing.

Group roles are cluster-wide: run installs into two databases of one PostgreSQL cluster one after
the other.

## Upgrading the application

Stop the roles a migration in the new core release names, run bootstrap with the new image against
the existing database, private credential seed and bootstrap state, then start the roles. On
Kubernetes, rerun the provision Job against the existing state volume, then apply the new templates.
A migration that times out on a table lock rolls back; resolve the blocking transaction and rerun
bootstrap.
