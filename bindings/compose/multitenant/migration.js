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
//   loadGrants (below)                   the cohort history load (`nightscout load`, core lib/tenant-archive/import.js)
//                                        writes as this login (core C6(3), ruled 2026-12-01, M1 option (a)): core's
//                                        load-mode insertion grants on the archive's six domains (ordinary-deployment-
//                                        grants insertionGrants mode 'load': the reads and inserts an initial import
//                                        makes; no UPDATE, DELETE or view), and the tenant write clock's floor
//                                        (SELECT(tenant_id,last_stamp), UPDATE(last_stamp)). The evaluator pending mark is
//                                        writer-driven.grants above. Nothing else. A window repair (load with --window)
//                                        deletes the window and is outside this set (refused 42501). A core without the
//                                        'load' mode is refused here (MIGRATION_GRANTS_LOAD_UNSUPPORTED).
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
  // The load's revocations come first (they clear the archive and storage-keys schemas for this login), then the rest.
  return [
    ...loadGrants(l),
    ...require('../../lib/legacy-move/record-postgres').grants({ namespace: schema(l), writer: who }),
    ...require('../../lib/tenant-activity/postgres').grants({ namespace: ns.control, operator: who }),
    ...require('../../lib/writer-driven').grants({ namespace: ns.eval_checkpoint, roles: [who] }),
    ...windowGrants(ns.control, who),
  ];
}

// The cohort load's target grants (core lib/tenant-archive/import.js, initial mode: COPY into session staging, insert
// under the tenant binding, the seal lock and sealed days for device status, the clock floor). Same layout rule as
// core's ordinary-deployment-grants: lean entries and treatments name the storage-keys catalogue, device status its
// namespace. A deployment provisioned with the earlier restore-mode set loses it here: every privilege this login holds
// in the archive and storage-keys schemas is revoked before the load set is granted (this login holds nothing else
// there).
function loadGrants (l) {
  const ns = l.namespaces, who = role(l), keys = ns.storageKeys, q = require('./config').quote;
  const { insertionGrants } = require('../../lib/server/ordinary-deployment-grants');
  const layout = domain => keys && ['entries', 'treatments'].includes(domain)
    ? { storageKeysNamespace: keys, catalogue: require('../../lib/storage/lean-storage-keys').domainCatalogue(domain) }
    : keys && domain === 'devicestatus' ? { storageKeysNamespace: keys } : {};
  const domains = require('../../lib/tenant-archive/format').DOMAINS;
  const sql = [];
  for (const name of [...new Set([...domains.map(domain => ns[domain]), ...(keys ? [keys] : [])])]) {
    for (const kind of ['TABLES', 'SEQUENCES', 'FUNCTIONS']) sql.push('REVOKE ALL ON ALL ' + kind + ' IN SCHEMA ' + q(name) + ' FROM ' + q(who));
  }
  for (const domain of domains) {
    sql.push('GRANT USAGE ON SCHEMA ' + q(ns[domain]) + ' TO ' + q(who));
    let granted;
    try { granted = insertionGrants({ namespace: ns[domain], domain, role: who, mode: 'load', ...layout(domain) }); } catch (error) {
      if (error instanceof TypeError && /mode/.test(error.message)) throw fail('MIGRATION_GRANTS_LOAD_UNSUPPORTED');
      throw error;
    }
    sql.push(...granted);
  }
  sql.push('GRANT USAGE ON SCHEMA ' + q(ns.clock) + ' TO ' + q(who));
  sql.push('GRANT SELECT (tenant_id,last_stamp), UPDATE (last_stamp) ON ' + q(ns.clock) + '.' + q('tenant_write_clock') + ' TO ' + q(who));
  // The storage-keys grants repeat for each lean domain; one copy each.
  return [...new Set(sql)];
}

function windowGrants (namespace, who) {
  const sql = require('../../lib/tenant-lifecycle/maintenance-window').operatorGrants({ namespace, role: who, recommission: false });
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

module.exports = { NAME, directory, seed, read, role, schema, grants, loadGrants, render, ensure };
