'use strict';
// Database provisioning and the device-status seal job against a real PostgreSQL (core contracts C3(7), C6(3)).
// bootstrap.js ensureDatabase runs as an installer that is not a superuser (CREATEROLE, BYPASSRLS, CREATE on the
// database, ADMIN on pg_use_reserved_connections and pg_read_all_stats); a privilege test pins that every login is a
// member of its one group role and holds nothing itself, and what a few logins can and cannot do. Then the seal job runs
// with the rendered credentials. Opt-in: NS_PROVISIONING_TEST_PG_ADMIN_URL is a superuser URL of a DISPOSABLE server
// (the test creates its own database and installer, refuses a server that already has the deployment's logins or group
// roles, and drops everything it created at the end). Run it from the core checkout this directory is overlaid on.
//
//   NS_PROVISIONING_TEST_PG_ADMIN_URL=postgres://postgres:...@127.0.0.1:<port>/postgres node --test deploy/multitenant/provisioning.integration.test.js
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const adminUrl = process.env.NS_PROVISIONING_TEST_PG_ADMIN_URL;
const plan = require('./config'), seal = require('./seal'), migration = require('./migration'), vcpool = require('./vcpool'), credentials = require('./credentials'), render = require('./render');
const core = path.resolve(__dirname, '../..');
const T = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333'];
const DAY = 86400000, today = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate());
const AGES = [9, 8, 6, 1, 0], PER_DAY = 4;
// Roles that own objects and never log in (core migrations/postgres/0001_tenancy.sql); only the seal owner reaches one.
const OWNERS = ['nightscout_owner', 'nightscout_devicestatus_owner', 'nightscout_management_authority'];

const attributes = async (db, role) => (await db.query('SELECT rolsuper,rolcreaterole,rolcreatedb,rolcanlogin,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=$1', [role])).rows[0];
const memberships = async (db, role) => (await db.query(`SELECT r.rolname FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.roleid
  WHERE m.member=$1::regrole::oid ORDER BY 1`, [role])).rows.map(row => row.rolname);
const reaches = async (db, role, target) => (await db.query("SELECT pg_has_role($1,$2,'MEMBER') AS held", [role, target])).rows[0].held;
// Every ACL entry whose grantee is `role` itself (not inherited, not PUBLIC), on any object kind.
const directGrants = async (db, role) => (await db.query(`SELECT kind||' '||object||' '||privilege AS grant_ FROM (
    SELECT 'relation' AS kind, c.oid::regclass::text AS object, a.privilege_type AS privilege FROM pg_class c, aclexplode(c.relacl) a WHERE a.grantee=$1::regrole::oid
    UNION ALL SELECT 'column', c.oid::regclass::text||'.'||t.attname, a.privilege_type FROM pg_attribute t JOIN pg_class c ON c.oid=t.attrelid, aclexplode(t.attacl) a WHERE a.grantee=$1::regrole::oid
    UNION ALL SELECT 'schema', n.nspname, a.privilege_type FROM pg_namespace n, aclexplode(n.nspacl) a WHERE a.grantee=$1::regrole::oid
    UNION ALL SELECT 'function', p.oid::regprocedure::text, a.privilege_type FROM pg_proc p, aclexplode(p.proacl) a WHERE a.grantee=$1::regrole::oid
    UNION ALL SELECT 'database', d.datname, a.privilege_type FROM pg_database d, aclexplode(d.datacl) a WHERE a.grantee=$1::regrole::oid
  ) x ORDER BY 1`, [role])).rows.map(row => row.grant_);

// The privilege test: throws on the first property that does not hold.
async function assertLogins (db, kinds) {
  for (const kind of kinds) {
    const login = plan.LOGINS[kind];
    assert.deepEqual(await attributes(db, login), { rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolcanlogin: true, rolreplication: false, rolbypassrls: false }, login + ' attributes');
    assert.deepEqual(await memberships(db, login), [plan.group(kind)], login + ' memberships');
    assert.deepEqual(await directGrants(db, login), [], login + ' direct grants');
    for (const owner of OWNERS) {
      assert.equal(await reaches(db, login, owner), kind === 'seal_owner' && owner === 'nightscout_devicestatus_owner', login + ' reaches ' + owner);
    }
  }
}

// 'ok', 'denied' (42501 permission denied), or the SQLSTATE and message of any other outcome, each statement under the
// first tenant's binding in one rolled-back transaction.
async function asLogin (uri, statements) {
  const { Client } = require('pg'), c = new Client({ connectionString: uri }); await c.connect();
  const out = [];
  try {
    await c.query('BEGIN');
    await c.query("SELECT set_config('app.current_tenant_id',$1,true)", [T[0]]);
    for (const sql of statements) {
      await c.query('SAVEPOINT p');
      try { await c.query(sql); out.push('ok'); await c.query('RELEASE SAVEPOINT p'); } catch (error) {
        out.push(error.code === '42501' && /^permission denied/.test(error.message) ? 'denied' : error.code + ' ' + error.message);
        await c.query('ROLLBACK TO SAVEPOINT p');
      }
    }
  } finally { await c.query('ROLLBACK').catch(() => {}); await c.end(); }
  return out;
}

test('provisioning and the seal job on a real PostgreSQL', { skip: !adminUrl && 'NS_PROVISIONING_TEST_PG_ADMIN_URL not set', timeout: 300000 }, async t => {
  const { Client } = require('pg'), { ObjectId } = require('mongodb'), { encodeDocument } = require('../../lib/storage/postgres-identity');
  const q = plan.quote, database = 'nsprovit_' + crypto.randomBytes(4).toString('hex'), installer = 'nsprovit_installer_' + crypto.randomBytes(4).toString('hex');
  const installerPassword = crypto.randomBytes(24).toString('hex');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-prov-it-')), creds = path.join(work, 'credentials'), output = path.join(work, 'roles');
  const url = new URL(adminUrl);
  const server = new Client({ connectionString: url.toString() }); await server.connect();
  const ours = Object.values(plan.LOGINS);
  const present = (await server.query("SELECT rolname FROM pg_roles WHERE rolname=ANY($1::text[]) OR rolname LIKE 'nightscout\\_%'", [ours])).rows;
  if (present.length) { await server.end(); assert.fail('a disposable server without the deployment\'s logins or group roles is required'); }
  await server.query('CREATE DATABASE ' + q(database));
  // The installer core's baseline documents (0001_tenancy.sql): no superuser.
  await server.query('CREATE ROLE ' + q(installer) + " LOGIN CREATEROLE BYPASSRLS NOSUPERUSER PASSWORD '" + installerPassword + "'");
  await server.query('GRANT CREATE ON DATABASE ' + q(database) + ' TO ' + q(installer));
  await server.query('GRANT pg_use_reserved_connections, pg_read_all_stats TO ' + q(installer) + ' WITH ADMIN OPTION');
  url.pathname = '/' + database;
  const superuser = new Client({ connectionString: url.toString() }); await superuser.connect();
  const pg = new URL(url.toString()); pg.username = installer; pg.password = installerPassword;
  const admin = new Client({ connectionString: pg.toString() }); await admin.connect();
  const host = { host: url.hostname, port: Number(url.port || 5432), database };
  const loginUri = (kind, password) => plan.loginURL(kind, password, host);
  const sealFile = name => fs.readFileSync(path.join(output, 'seal', name), 'utf8').trim();
  const runJob = () => spawnSync(process.execPath, require('./seal-loop').COMMAND, { cwd: core, encoding: 'utf8',
    env: { PATH: process.env.PATH, NS_DEVICESTATUS_SEAL_URI: sealFile('ns_devicestatus_seal_uri'), NS_DEVICESTATUS_SEAL_OWNER_URI: sealFile('ns_devicestatus_seal_owner_uri') } });
  const count = async sql => Number((await superuser.query(sql)).rows[0].n);
  const lastLine = result => JSON.parse(result.stdout.trim().split('\n').pop());
  try {
    credentials.seed(creds); migration.seed(creds); seal.seed(creds); vcpool.seed(creds);
    const seeded = credentials.read(creds), bootstrap = require('./bootstrap');
    const kinds = Object.keys(plan.LOGINS);
    // bootstrap.js's database step, without Vault: the same step a fresh seed and every later start run.
    assert.deepEqual(await bootstrap.ensureDatabase({ admin, pg, seeded, options: { credentials: creds } }), { vcpool: 'ready', migration: 'ready', seal: 'ready' });
    await bootstrap.ensureDatabase({ admin, pg, seeded, options: { credentials: creds } }); // idempotent
    seal.render({ output, credentials: creds, postgres: host, write: render.write });
    const passwords = { ...seeded.postgres, migration: migration.read(creds), vcpool: vcpool.read(creds).postgres.vcpool, ...seal.read(creds) };

    await t.test('every login is a member of its one group role and holds nothing itself', async () => { await assertLogins(superuser, kinds); });

    await t.test('red control: an owner membership, a direct grant or a bypass attribute fails the privilege test', async () => {
      const break_ = async (sql, undo) => {
        await superuser.query(sql);
        try { await assert.rejects(assertLogins(superuser, kinds), undefined, sql); } finally { await superuser.query(undo); }
      };
      await break_('GRANT nightscout_owner TO ns_api', 'REVOKE nightscout_owner FROM ns_api');
      await break_('GRANT nightscout_admin TO ns_seal_operator', 'REVOKE nightscout_admin FROM ns_seal_operator');
      await break_('GRANT SELECT ON nightscout.secret_records TO ns_seal_operator', 'REVOKE SELECT ON nightscout.secret_records FROM ns_seal_operator');
      await break_('ALTER ROLE ns_migration BYPASSRLS', 'ALTER ROLE ns_migration NOBYPASSRLS');
      await assertLogins(superuser, kinds);
    });

    await t.test('what a login can and cannot do is its group role\'s', async () => {
      assert.deepEqual(await asLogin(loginUri('ui', passwords.ui), ["SELECT * FROM nightscout.tenant_registry_lookup('a.example.test','alias')",
        'SELECT count(*) FROM nightscout.entries_rows', 'SELECT count(*) FROM nightscout.tenant_registry']), ['ok', 'denied', 'denied'], 'ui');
      assert.deepEqual(await asLogin(loginUri('realtime', passwords.realtime), ['SELECT count(*) FROM nightscout.entries_rows',
        'DELETE FROM nightscout.entries_rows WHERE false', 'SELECT count(*) FROM nightscout.secret_records']), ['ok', 'denied', 'denied'], 'realtime');
      assert.deepEqual(await asLogin(loginUri('seal_operator', passwords.seal_operator), ['SELECT count(*) FROM nightscout.tenant_lifecycle_windows',
        'UPDATE nightscout.tenant_lifecycle_windows SET phase=phase WHERE false', 'SELECT count(*) FROM nightscout.secret_records']), ['ok', 'denied', 'denied'], 'seal operator');
      assert.deepEqual(await asLogin(loginUri('migration', passwords.migration), ['SELECT count(*) FROM nightscout.entries_rows',
        'UPDATE nightscout.entries_rows SET sgv=sgv WHERE false', 'DELETE FROM nightscout.devicestatus_days WHERE false']), ['ok', 'denied', 'denied'], 'migration');
      // The seal owner login holds nothing it has not set its role for.
      assert.deepEqual(await asLogin(loginUri('seal_owner', passwords.seal_owner), ['SELECT count(*) FROM nightscout.secret_records']), ['denied'], 'seal owner');
    });

    // Synthetic tenants, each with documents on old and recent days; each tenant has an active lifecycle window.
    const lockKey = require('../../lib/tenant-registry/rules').lockKey;
    for (const tenant of T) {
      await superuser.query("INSERT INTO nightscout.tenant_lifecycle_windows(tenant_id,lock_key,phase,generation) VALUES($1,$2,'active',1)", [tenant, lockKey(tenant)]);
      await superuser.query('BEGIN');
      await superuser.query("SELECT set_config('app.current_tenant_id',$1,true)", [tenant]);
      for (const age of AGES) for (let i = 0; i < PER_DAY; i++) {
        const at = today - age * DAY + i * 3600000, row = encodeDocument({ _id: new ObjectId(), created_at: new Date(at).toISOString(), device: 'loop://synthetic',
          srvModified: at + 1000, srvCreated: at + 1000, openaps: { iob: { iob: 1 + i } } });
        await superuser.query('INSERT INTO nightscout.devicestatus(tenant_id,id_kind,doc) VALUES($1,$2,$3)', [tenant, row.id_kind, row.doc]);
      }
      await superuser.query('COMMIT');
    }
    const rows = T.length * AGES.length * PER_DAY, oldRows = T.length * 3 * PER_DAY;
    assert.equal(await count('SELECT count(*) n FROM nightscout.devicestatus_rows'), rows);

    await t.test('red control: without its group membership the seal owner login is refused; a later start grants it again', async () => {
      // The installer granted it, so the revoke names that grantor.
      await superuser.query('REVOKE nightscout_seal_owner FROM ns_seal_owner GRANTED BY ' + q(installer));
      assert.deepEqual(await memberships(superuser, 'ns_seal_owner'), []);
      const result = runJob();
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, /42501/);
      assert.equal(await count('SELECT count(*) n FROM nightscout.devicestatus_days'), 0);
      await bootstrap.ensureDatabase({ admin, pg, seeded, options: { credentials: creds } });
      await assertLogins(superuser, kinds);
    });

    await t.test('the command, run with the rendered credentials, seals every tenant and leaves tomorrow\'s partition', async () => {
      const result = runJob();
      assert.equal(result.status, 0, result.stderr);
      const line = lastLine(result);
      assert.deepEqual([line.failed, line.suspended, line.nextDayPartition, line.tenants, line.sealed, line.sealedTenantDays], [[], [], true, T.length, oldRows, T.length * 3]);
      assert.equal(await count('SELECT count(*) n FROM nightscout.devicestatus_days'), T.length * 3);
      assert.equal(await count('SELECT count(*) n FROM nightscout.devicestatus_rows'), rows - oldRows);
      // Day partitions the job made belong to the device-status owner role, as the parent does (C6(3)).
      const owners = (await superuser.query(`SELECT DISTINCT pg_get_userbyid(c.relowner) AS owner FROM pg_inherits i JOIN pg_class c ON c.oid=i.inhrelid
        WHERE i.inhparent='nightscout.devicestatus_rows'::regclass AND c.relname ~ '^devicestatus_rows_[0-9]{8}$'`)).rows.map(row => row.owner);
      assert.deepEqual(owners, ['nightscout_devicestatus_owner']);
      // A repeat run has nothing left to seal and still succeeds.
      const again = runJob();
      assert.equal(again.status, 0, again.stderr);
      assert.equal(lastLine(again).sealed, 0);
      await assertLogins(superuser, kinds);
    });

    await t.test('a later run detaches and drops emptied day partitions with the same two logins', async () => {
      const job = require('../../scripts/seal-devicestatus');
      const result = await job.sealAll({ ownerConnectionString: sealFile('ns_devicestatus_seal_owner_uri'), connectionString: sealFile('ns_devicestatus_seal_uri'),
        now: Date.now() + 10 * DAY, all: true });
      assert.deepEqual([result.failed, result.nextDayPartition], [[], true]);
      assert.ok(result.dropped.length > 0, JSON.stringify(result));
      // `now` moves the job's clock for the day partitions and the tenant phase; the fold horizon is the server's, so the recent days stay hot.
      assert.equal(await count('SELECT count(*) n FROM nightscout.devicestatus_rows'), T.length * 2 * PER_DAY);
      assert.equal(await count('SELECT count(*) n FROM nightscout.devicestatus_days'), T.length * 3);
      for (const day of result.dropped) assert.equal(await count("SELECT count(*) n FROM pg_class WHERE relname='devicestatus_rows_" + day.replace(/-/g, '') + "'"), 0, day);
    });
  } finally {
    await admin.end().catch(() => {});
    await superuser.end().catch(() => {});
    await server.query('DROP DATABASE IF EXISTS ' + q(database) + ' WITH (FORCE)');
    const created = (await server.query("SELECT rolname FROM pg_roles WHERE rolname=ANY($1::text[]) OR rolname LIKE 'nightscout\\_%'", [ours])).rows.map(row => q(row.rolname));
    if (created.length) await server.query('DROP ROLE ' + created.join(','));
    await server.query('DROP ROLE IF EXISTS ' + q(installer));
    await server.end();
    fs.rmSync(work, { recursive: true, force: true });
  }
});
