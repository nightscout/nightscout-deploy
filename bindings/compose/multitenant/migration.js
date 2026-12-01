'use strict';

// The legacy move controller's deployment identity (core lib/legacy-move, deployment-settings.js
// `migration`). The admin role reads one connection, NS_MIGRATION_PG, and with it runs the move
// record in <prefix>_migration, the maintenance windows and the connector-side evaluator work.
// Seeded with every project: one password under <credentials>/migration/migration, one login
// <prefix>_migration, one schema <prefix>_migration. The grants are core's, never restated here:
//   legacy-move/record-postgres.grants   the move record (own schema)
//   tenant-activity/postgres.grants      the activity ledger the controller reads and marks
//   writer-driven.grants                 the evaluator work rows it requeues
//   tenant-lifecycle/maintenance-window.operatorGrants   the controller's maintenance window, with the
//                                        deployment's native selection bound and `recommission: false`
//                                        (the move never recommissions; core round 3 O7, 7088e532a). The
//                                        recommission control's wider UPDATE on tenant_activity would make
//                                        core's activity screen refuse the controller's operator capability
//                                        (ACTIVITY_STORE_UNSAFE), so a core without the option is refused here.
//                                        It does include the recommission readiness grants (core C6(3),
//                                        FIX-LMGEN option B, 2026-12-01), so the load step's restore window is
//                                        admitted on the native catalogue; a core without them is refused here.
// Restore authority is per deployment and operator role (core C6(5)): core admits this role's restore
// window for every tenant without an inactive tenant_lifecycle_restore_authority row (a revocation).
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const NAME = 'migration';
const VALUE = /^[a-f0-9]{64}$/;
const fail = code => Object.assign(new Error(code), { code });

const directory = credentials => path.join(credentials, NAME);
function seed (credentials) {
  fs.mkdirSync(directory(credentials), { mode: 0o700 });
  fs.writeFileSync(path.join(directory(credentials), NAME), crypto.randomBytes(32).toString('hex') + '\n', { mode: 0o600, flag: 'wx' });
}
// null when not seeded.
function read (credentials) {
  const file = path.join(directory(credentials), NAME);
  if (!fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, 'utf8').trim();
  if (!VALUE.test(text)) throw fail('SEEDED_MIGRATION_CREDENTIAL_INVALID');
  return text;
}
const role = l => l.prefix + '_migration', schema = l => l.prefix + '_migration';

function grants (l) {
  const ns = l.namespaces, who = role(l);
  return [
    ...require('../../lib/legacy-move/record-postgres').grants({ namespace: schema(l), writer: who }),
    ...require('../../lib/tenant-activity/postgres').grants({ namespace: ns.control, operator: who }),
    ...require('../../lib/writer-driven').grants({ namespace: ns.eval_checkpoint, roles: [who] }),
    ...windowGrants(ns.control, who, l.prefix)
  ];
}

function windowGrants (namespace, who, prefix) {
  const sql = require('../../lib/tenant-lifecycle/maintenance-window').operatorGrants({ namespace, role: who,
    nativeSelection: require('./config').nativeSelection(prefix), recommission: false });
  // A core older than the `recommission` option ignores it and adds the recommission control.
  if (sql.some(line => /deletion_request_id|paused_before_deletion/.test(line))) throw fail('MIGRATION_GRANTS_RECOMMISSION_UNSUPPORTED');
  // A core before C6(3) option B leaves the readiness grants out and every load's window is refused.
  if (!sql.some(line => /UPDATE \(activated\) ON "[a-z0-9_]+"\.tenant_lifecycle_recommission/.test(line))) throw fail('MIGRATION_GRANTS_WINDOW_UNSUPPORTED');
  return sql;
}

// The admin role document's migration connection; null when not seeded.
function render ({ output, credentials, l, postgres, write }) {
  const password = read(credentials), file = path.join(output, 'admin', 'ns_migration_pg');
  if (!password) { fs.rmSync(file, { force: true }); return null; }
  const url = new URL('postgres://' + postgres.host + ':' + postgres.port + '/' + encodeURIComponent(postgres.database));
  url.username = role(l); url.password = password;
  write(file, url.toString() + '\n');
  return 1;
}

// Fresh and existing paths alike; idempotent. Not seeded: a no-op.
async function ensure ({ admin, pg, l, credentials, options = {} }) {
  const password = read(credentials);
  if (!password) return { migration: 'not-seeded' };
  const q = require('./config').quote;
  if (!(await admin.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [role(l)])).rowCount) {
    // Hex only (read()), so the literal cannot leave its quotes.
    await admin.query('CREATE ROLE ' + q(role(l)) + " LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD '" + password + "'");
  }
  if (!(await admin.query('SELECT 1 FROM pg_namespace WHERE nspname=$1', [schema(l)])).rowCount) await admin.query('CREATE SCHEMA ' + q(schema(l)));
  await require('../../lib/migrations/postgres').run('up', { direct: true, connectionString: pg.toString(), namespace: schema(l),
    catalogue: require('../../lib/legacy-move/postgres-candidate.json'), statementTimeoutMs: options.migrationStatementTimeoutMs, indexBuildTimeoutMs: options.indexBuildTimeoutMs });
  for (const sql of grants(l)) await admin.query(sql);
  return { migration: 'ready' };
}

module.exports = { NAME, directory, seed, read, role, schema, grants, render, ensure };
