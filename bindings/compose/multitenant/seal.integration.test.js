'use strict';
// The device-status seal job against a real PostgreSQL: the provisioned logins run core's actual command, and a
// privilege test pins what each login holds. Opt-in: NS_SEAL_TEST_PG_ADMIN_URL is a superuser URL of a DISPOSABLE
// server (the test creates its own database, creates the nsdemo_* roles and drops both at the end; it refuses a
// server that already has nsdemo_* roles). Run it from the core checkout this directory is overlaid on.
//
//   NS_SEAL_TEST_PG_ADMIN_URL=postgres://postgres:...@127.0.0.1:<port>/postgres node --test deploy/multitenant/seal.integration.test.js
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const adminUrl = process.env.NS_SEAL_TEST_PG_ADMIN_URL;
process.env.NS_STORAGE_KEYS_NAMESPACE = 'nsdemo_storage_keys';
const plan = require('./config'), seal = require('./seal'), migration = require('./migration'), credentials = require('./credentials'), render = require('./render');
const core = path.resolve(__dirname, '../..');
const T = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333'];
const DAY = 86400000, today = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate());
const AGES = [9, 8, 6, 1, 0], PER_DAY = 4;

// What each seal login holds, as the server reports it. The owner's authority is membership in the table-owner
// role and nothing granted to it directly; the operator's is exactly the list below.
const OPERATOR = Object.freeze({
  'nsdemo_control.tenant_lifecycle_windows': ['SELECT'],
  'nsdemo_devicestatus.devicestatus': ['SELECT', 'INSERT(tenant_id,doc,id_kind)', 'UPDATE(doc,id_kind)', 'DELETE'],
  'nsdemo_devicestatus.devicestatus_days': ['SELECT', 'INSERT(tenant,day,body,ids,identifiers,max_srv_modified,min_srv_modified,count)', 'DELETE'],
  'nsdemo_devicestatus.devicestatus_rows': ['SELECT', 'INSERT(doc,resend_order,day)', 'UPDATE(doc,day)', 'DELETE'],
  'nsdemo_devicestatus.tenant_seal_lock': ['SELECT', 'INSERT(tenant_id)', 'UPDATE(tenant_id)'],
  'nsdemo_storage_keys.schema_migrations': ['SELECT'],
  'nsdemo_storage_keys.storage_labels': ['SELECT', 'INSERT(tenant_id,kind,value)'],
  'nsdemo_storage_keys.storage_tenant_keys': ['SELECT', 'INSERT(tenant_id)'],
  'function nsdemo_devicestatus.clinical_instant_ms(jsonb)': ['EXECUTE'],
  'function nsdemo_devicestatus.devicestatus_day_of(jsonb)': ['EXECUTE'],
  'function nsdemo_devicestatus.devicestatus_write()': ['EXECUTE'],
  'function nsdemo_devicestatus.window_time_text(jsonb)': ['EXECUTE'],
  'function nsdemo_storage_keys.ensure_storage_tenant_key()': ['EXECUTE'],
  'function nsdemo_storage_keys.intern_storage_label(text,text)': ['EXECUTE'],
  'function nsdemo_storage_keys.storage_label(text,integer)': ['EXECUTE'],
  'function nsdemo_storage_keys.storage_tenant_key()': ['EXECUTE'],
  'schema nsdemo_control': ['USAGE'], 'schema nsdemo_devicestatus': ['USAGE'], 'schema nsdemo_storage_keys': ['USAGE']
});

// Every privilege `role` holds, effective, outside the system schemas; null attributes and memberships included.
async function inventory (admin, role) {
  const out = {};
  const relations = (await admin.query(`SELECT c.oid::int AS oid, n.nspname||'.'||c.relname AS rel FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname NOT IN ('pg_catalog','information_schema','pg_toast') AND c.relkind IN ('r','p','v','m','f','S') ORDER BY 2`)).rows;
  for (const relation of relations) {
    const have = [];
    for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) {
      if ((await admin.query('SELECT has_table_privilege($1,$2::oid,$3) AS held', [role, relation.oid, privilege])).rows[0].held) have.push(privilege);
      else if (['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'].includes(privilege)) {
        const columns = (await admin.query(`SELECT a.attname FROM pg_attribute a WHERE a.attrelid=$1::oid AND a.attnum>0 AND NOT a.attisdropped
          AND has_column_privilege($2,$1::oid,a.attnum,$3) ORDER BY a.attnum`, [relation.oid, role, privilege])).rows.map(row => row.attname);
        if (columns.length) have.push(privilege + '(' + columns.join(',') + ')');
      }
    }
    if (have.length) out[relation.rel] = have;
  }
  const explicit = (await admin.query(`SELECT 'schema '||n.nspname AS object, string_agg(a.privilege_type,',' ORDER BY a.privilege_type) AS held
      FROM pg_namespace n, aclexplode(n.nspacl) a WHERE a.grantee=$1::regrole::oid GROUP BY 1
    UNION ALL SELECT 'function '||replace(p.oid::regprocedure::text,'"',''), string_agg(a.privilege_type,',' ORDER BY a.privilege_type)
      FROM pg_proc p, aclexplode(p.proacl) a WHERE a.grantee=$1::regrole::oid GROUP BY p.oid
    UNION ALL SELECT 'database '||d.datname, string_agg(a.privilege_type,',' ORDER BY a.privilege_type)
      FROM pg_database d, aclexplode(d.datacl) a WHERE a.grantee=$1::regrole::oid GROUP BY d.datname ORDER BY 1`, [role])).rows;
  for (const row of explicit) out[row.object] = row.held.split(',');
  return out;
}
// Every ACL entry whose grantee is `role` itself (not inherited, not PUBLIC), on any object kind.
const directGrants = async (admin, role) => (await admin.query(`SELECT kind||' '||object||' '||privilege AS grant_ FROM (
    SELECT 'relation' AS kind, n.nspname||'.'||c.relname AS object, a.privilege_type AS privilege FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace, aclexplode(c.relacl) a WHERE a.grantee=$1::regrole::oid
    UNION ALL SELECT 'column', n.nspname||'.'||c.relname||'.'||t.attname, a.privilege_type FROM pg_attribute t JOIN pg_class c ON c.oid=t.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace, aclexplode(t.attacl) a WHERE a.grantee=$1::regrole::oid
    UNION ALL SELECT 'schema', n.nspname, a.privilege_type FROM pg_namespace n, aclexplode(n.nspacl) a WHERE a.grantee=$1::regrole::oid
    UNION ALL SELECT 'function', p.oid::regprocedure::text, a.privilege_type FROM pg_proc p, aclexplode(p.proacl) a WHERE a.grantee=$1::regrole::oid
    UNION ALL SELECT 'database', d.datname, a.privilege_type FROM pg_database d, aclexplode(d.datacl) a WHERE a.grantee=$1::regrole::oid
  ) x ORDER BY 1`, [role])).rows.map(row => row.grant_);
const attributes = async (admin, role) => (await admin.query('SELECT rolsuper,rolinherit,rolcreaterole,rolcreatedb,rolcanlogin,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=$1', [role])).rows[0];
const memberships = async (admin, role) => (await admin.query(`SELECT r.rolname||' inherit='||m.inherit_option||' set='||m.set_option AS membership
  FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.roleid WHERE m.member=$1::regrole::oid ORDER BY 1`, [role])).rows.map(row => row.membership);

// The privilege test: throws on the first property that does not hold.
async function assertPrivileges (admin, l, { loginRoles }) {
  const r = seal.roles(l);
  // C6(1) and C6(3): no serving login and no migration login is a member of the table-owner role, directly or through another role.
  const members = (await admin.query(`SELECT r.rolname FROM pg_roles r WHERE r.rolname<>$1 AND NOT r.rolsuper AND pg_has_role(r.oid, $1::regrole::oid, 'MEMBER') ORDER BY 1`, [l.owner])).rows.map(row => row.rolname);
  assert.deepEqual(members, [r.seal_owner], 'members of the table-owner role');
  for (const role of loginRoles) {
    const a = await attributes(admin, role);
    assert.ok(!a.rolsuper && !a.rolbypassrls && !a.rolcreaterole && !a.rolcreatedb && !a.rolreplication, role + ' attributes');
  }
  // The seal owner: a login, bypass only as measured, membership in the owner role with no SET, nothing granted directly.
  assert.deepEqual(await attributes(admin, r.seal_owner), { rolsuper: false, rolinherit: true, rolcreaterole: false, rolcreatedb: false, rolcanlogin: true,
    rolreplication: false, rolbypassrls: seal.SEAL_OWNER_ATTRIBUTES.bypassrls });
  assert.deepEqual(await memberships(admin, r.seal_owner), [l.owner + ' inherit=true set=false']);
  // Its effective table rights are the owner role's (every table that role owns); a grant made to the login itself would be anything else.
  assert.deepEqual(await directGrants(admin, r.seal_owner), [], 'direct grants of the seal owner');
  // The seal operator: tenant-bound, no membership, exactly the listed privileges.
  assert.deepEqual(await attributes(admin, r.seal_operator), { rolsuper: false, rolinherit: true, rolcreaterole: false, rolcreatedb: false, rolcanlogin: true,
    rolreplication: false, rolbypassrls: false });
  assert.deepEqual(await memberships(admin, r.seal_operator), []);
  const operator = await inventory(admin, r.seal_operator);
  for (const key of Object.keys(operator)) if (key.startsWith('database ')) delete operator[key];
  assert.deepEqual(operator, OPERATOR, 'privileges of the seal operator');
}

test('seal logins on a real PostgreSQL', { skip: !adminUrl && 'NS_SEAL_TEST_PG_ADMIN_URL not set', timeout: 300000 }, async t => {
  const { Client } = require('pg'), { ObjectId } = require('mongodb'), { encodeDocument } = require('../../lib/storage/postgres-identity');
  const l = plan.layout(), q = plan.quote, r = seal.roles(l), database = 'nssealit_' + crypto.randomBytes(4).toString('hex');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-seal-it-')), creds = path.join(work, 'credentials'), output = path.join(work, 'roles');
  const url = new URL(adminUrl); const base = url.toString();
  const server = new Client({ connectionString: base }); await server.connect();
  if ((await server.query("SELECT count(*)::int AS n FROM pg_roles WHERE rolname LIKE 'nsdemo\\_%'")).rows[0].n !== 0) {
    await server.end();
    assert.fail('a disposable server with no nsdemo_ roles is required');
  }
  await server.query('CREATE DATABASE ' + q(database));
  url.pathname = '/' + database;
  const pg = new URL(url.toString()), admin = new Client({ connectionString: pg.toString() });
  await admin.connect();
  const host = { host: url.hostname, port: Number(url.port || 5432), database };
  const runJob = (extra = {}) => spawnSync(process.execPath, ['scripts/seal-devicestatus.js', l.namespaces.devicestatus, l.namespaces.control], { cwd: core, encoding: 'utf8',
    env: { PATH: process.env.PATH, NS_DEVICESTATUS_SEAL_URI: fs.readFileSync(path.join(output, 'seal', 'ns_devicestatus_seal_uri'), 'utf8').trim(),
      NS_DEVICESTATUS_SEAL_OWNER_URI: fs.readFileSync(path.join(output, 'seal', 'ns_devicestatus_seal_owner_uri'), 'utf8').trim(), ...extra } });
  const count = async sql => Number((await admin.query(sql)).rows[0].n);
  const lastLine = result => JSON.parse(result.stdout.trim().split('\n').pop());
  try {
    credentials.seed(creds); migration.seed(creds); seal.seed(creds);
    const seeded = credentials.read(creds, plan.loginRoleKinds(l)), bootstrap = require('./bootstrap');
    // What bootstrap.js does on a fresh database, without Vault: roles, catalogues, grants, then the migration and seal identities.
    await admin.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    await admin.query('CREATE ROLE ' + q(l.owner) + ' NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION');
    await admin.query('CREATE ROLE ' + q(l.managementAuthorityOwner) + ' NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION');
    for (const [kind, role] of Object.entries(l.roles)) await admin.query(plan.NOLOGIN_ROLE_KINDS.includes(kind) ? bootstrap.nologinSQL(role) : bootstrap.loginSQL(role, seeded.postgres[kind]));
    await bootstrap.migrate(admin, pg, l, plan.catalogues(), true, {});
    assert.deepEqual(await migration.ensure({ admin, pg, l, credentials: creds, options: {} }), { migration: 'ready' });
    assert.deepEqual(await seal.ensure({ admin, l, credentials: creds }), { seal: 'ready' });
    await seal.ensure({ admin, l, credentials: creds }); // idempotent
    const loginRoles = [...Object.entries(l.roles).filter(([kind]) => !plan.NOLOGIN_ROLE_KINDS.includes(kind)).map(([, role]) => role), migration.role(l), r.seal_operator];
    seal.render({ output, credentials: creds, l, postgres: host, write: render.write });

    await t.test('privilege test passes on the provisioned database', async () => { await assertPrivileges(admin, l, { loginRoles }); });

    await t.test('privilege test is red when a serving login, the migration login or a seal login gains more', async () => {
      const break_ = async (sql, undo) => {
        await admin.query(sql);
        try { await assert.rejects(assertPrivileges(admin, l, { loginRoles }), undefined, sql); } finally { await admin.query(undo); }
      };
      await break_('GRANT ' + q(l.owner) + ' TO ' + q(l.roles.api), 'REVOKE ' + q(l.owner) + ' FROM ' + q(l.roles.api));
      await break_('GRANT ' + q(l.owner) + ' TO ' + q(migration.role(l)), 'REVOKE ' + q(l.owner) + ' FROM ' + q(migration.role(l)));
      // Membership by way of another role is still membership.
      await break_('GRANT ' + q(r.seal_owner) + ' TO ' + q(l.roles.evaluator), 'REVOKE ' + q(r.seal_owner) + ' FROM ' + q(l.roles.evaluator));
      await break_('GRANT SELECT ON ' + q(l.namespaces.secrets) + '.secret_records TO ' + q(r.seal_operator), 'REVOKE SELECT ON ' + q(l.namespaces.secrets) + '.secret_records FROM ' + q(r.seal_operator));
      await break_('GRANT UPDATE ON ' + q(l.namespaces.control) + '.tenant_lifecycle_windows TO ' + q(r.seal_operator), 'REVOKE UPDATE ON ' + q(l.namespaces.control) + '.tenant_lifecycle_windows FROM ' + q(r.seal_operator));
      await break_('GRANT ' + q(l.roles.api) + ' TO ' + q(r.seal_operator), 'REVOKE ' + q(l.roles.api) + ' FROM ' + q(r.seal_operator));
      await break_('ALTER ROLE ' + q(r.seal_operator) + ' BYPASSRLS', 'ALTER ROLE ' + q(r.seal_operator) + ' NOBYPASSRLS');
      await break_('GRANT SELECT ON ' + q(l.namespaces.entries) + '.schema_migrations TO ' + q(r.seal_owner), 'REVOKE SELECT ON ' + q(l.namespaces.entries) + '.schema_migrations FROM ' + q(r.seal_owner));
      await assertPrivileges(admin, l, { loginRoles });
    });

    // Synthetic tenants, each with documents on old and recent days; each tenant has an active lifecycle window.
    const lockKey = require('../../lib/tenant-registry/rules').lockKey;
    for (const tenant of T) {
      await admin.query('INSERT INTO ' + q(l.namespaces.control) + ".tenant_lifecycle_windows(tenant_id,lock_key,phase,generation) VALUES($1,$2,'active',1)", [tenant, lockKey(tenant)]);
      await admin.query('BEGIN');
      await admin.query("SELECT set_config('app.current_tenant_id',$1,true)", [tenant]);
      for (const age of AGES) for (let i = 0; i < PER_DAY; i++) {
        const at = today - age * DAY + i * 3600000, row = encodeDocument({ _id: new ObjectId(), created_at: new Date(at).toISOString(), device: 'loop://synthetic',
          srvModified: at + 1000, srvCreated: at + 1000, openaps: { iob: { iob: 1 + i } } });
        await admin.query('INSERT INTO ' + q(l.namespaces.devicestatus) + '.devicestatus(tenant_id,id_kind,doc) VALUES($1,$2,$3)', [tenant, row.id_kind, row.doc]);
      }
      await admin.query('COMMIT');
    }
    const rows = T.length * AGES.length * PER_DAY, oldRows = T.length * 3 * PER_DAY;
    assert.equal(await count('SELECT count(*) n FROM ' + q(l.namespaces.devicestatus) + '.devicestatus_rows'), rows);

    await t.test('measured: table ownership with row_security = off is refused without BYPASSRLS (row-level security is forced)', async () => {
      await admin.query('ALTER ROLE ' + q(r.seal_owner) + ' NOBYPASSRLS');
      try {
        const result = runJob();
        assert.equal(result.status, 1);
        assert.match(result.stderr, /Device-status sealing failed 42501/);
        assert.equal(await count('SELECT count(*) n FROM ' + q(l.namespaces.devicestatus) + '.devicestatus_days'), 0);
      } finally { await admin.query('ALTER ROLE ' + q(r.seal_owner) + ' BYPASSRLS'); }
    });

    await t.test('the command, run with the rendered credentials, seals every tenant and leaves tomorrow\'s partition', async () => {
      const result = runJob();
      assert.equal(result.status, 0, result.stderr);
      const line = lastLine(result);
      assert.deepEqual([line.failed, line.suspended, line.nextDayPartition, line.tenants, line.sealed, line.sealedTenantDays], [[], [], true, T.length, oldRows, T.length * 3]);
      assert.equal(await count('SELECT count(*) n FROM ' + q(l.namespaces.devicestatus) + '.devicestatus_days'), T.length * 3);
      assert.equal(await count('SELECT count(*) n FROM ' + q(l.namespaces.devicestatus) + '.devicestatus_rows'), rows - oldRows);
      // Day partitions belong to the seal owner and the table-owner role keeps the parent.
      const owners = (await admin.query(`SELECT DISTINCT pg_get_userbyid(c.relowner) AS owner FROM pg_inherits i JOIN pg_class c ON c.oid=i.inhrelid
        WHERE i.inhparent=to_regclass($1) AND c.relname ~ '^devicestatus_rows_[0-9]{8}$'`, [l.namespaces.devicestatus + '.devicestatus_rows'])).rows.map(row => row.owner);
      assert.deepEqual(owners, [r.seal_owner]);
      await require('../../lib/storage/postgres-relation-inventory').assertRelationInventory(admin, { namespace: l.namespaces.devicestatus, tables: ['devicestatus'],
        sealedDeviceStatus: true, fail: (reason, name) => new Error(reason + ' ' + name) });
      // A repeat run has nothing left to seal and still succeeds.
      const again = runJob();
      assert.equal(again.status, 0, again.stderr);
      assert.equal(lastLine(again).sealed, 0);
      await assertPrivileges(admin, l, { loginRoles });
    });

    await t.test('a later run detaches and drops emptied day partitions with the same two logins', async () => {
      const job = require('../../scripts/seal-devicestatus');
      const result = await job.sealAll({ ownerConnectionString: fs.readFileSync(path.join(output, 'seal', 'ns_devicestatus_seal_owner_uri'), 'utf8').trim(),
        connectionString: fs.readFileSync(path.join(output, 'seal', 'ns_devicestatus_seal_uri'), 'utf8').trim(), namespace: l.namespaces.devicestatus,
        lifecycleNamespace: l.namespaces.control, now: Date.now() + 10 * DAY, all: true });
      assert.deepEqual([result.failed, result.nextDayPartition], [[], true]);
      assert.ok(result.dropped.length > 0, JSON.stringify(result));
      // `now` moves the job's clock for the day partitions and the tenant phase; the fold horizon is the server's, so the recent days stay hot.
      assert.equal(await count('SELECT count(*) n FROM ' + q(l.namespaces.devicestatus) + '.devicestatus_rows'), T.length * 2 * PER_DAY);
      assert.equal(await count('SELECT count(*) n FROM ' + q(l.namespaces.devicestatus) + '.devicestatus_days'), T.length * 3);
      for (const day of result.dropped) assert.equal(await count("SELECT count(*) n FROM pg_class WHERE relname='devicestatus_rows_" + day.replace(/-/g, '') + "'"), 0, day);
    });
  } finally {
    await admin.end().catch(() => {});
    await server.query('DROP DATABASE IF EXISTS ' + q(database) + ' WITH (FORCE)');
    const roles = (await server.query("SELECT rolname FROM pg_roles WHERE rolname LIKE 'nsdemo\\_%'")).rows.map(row => q(row.rolname));
    if (roles.length) await server.query('DROP ROLE ' + roles.join(','));
    await server.end();
    fs.rmSync(work, { recursive: true, force: true });
  }
});
