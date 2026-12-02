'use strict';
// The device-status seal job's logins (seal.js): seeding, the role document, and the statements prepare() issues and returns.
// The privilege measurement against a real PostgreSQL is seal.integration.test.js.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const seal = require('./seal'), credentials = require('./credentials'), render = require('./render');
process.env.NS_STORAGE_KEYS_NAMESPACE = 'nsdemo_storage_keys';
const plan = require('./config');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ns-seal-'));

test('the seal logins are not layout roles, so no serving, readiness or lifetime grant names them', () => {
  const l = plan.layout(), names = Object.values(seal.roles(l));
  assert.deepEqual(names, ['nsdemo_seal_owner', 'nsdemo_seal_operator']);
  for (const name of names) assert.ok(!Object.values(l.roles).includes(name));
  const everything = plan.grants(l).join('\n');
  for (const name of names) assert.ok(!everything.includes(name));
  // Seeded credentials of the layout roles do not include them either.
  assert.ok(!plan.loginRoleKinds(l).some(kind => seal.KINDS.includes(kind)));
});

test('seed creates one private password each; read refuses a missing or malformed one', () => {
  const dir = tmp(), creds = path.join(dir, 'c');
  try {
    fs.mkdirSync(creds);
    assert.equal(seal.read(creds), null);
    seal.seed(creds);
    const seeded = seal.read(creds);
    assert.deepEqual(Object.keys(seeded), ['seal_owner', 'seal_operator']);
    assert.notEqual(seeded.seal_owner, seeded.seal_operator);
    for (const kind of seal.KINDS) assert.equal(fs.statSync(path.join(creds, 'seal', kind)).mode & 0o777, 0o600);
    fs.writeFileSync(path.join(creds, 'seal', 'seal_owner'), 'short\n');
    assert.throws(() => seal.read(creds), { code: 'SEEDED_SEAL_CREDENTIAL_INVALID' });
    fs.rmSync(path.join(creds, 'seal', 'seal_operator'));
    fs.writeFileSync(path.join(creds, 'seal', 'seal_owner'), 'a'.repeat(64) + '\n');
    assert.throws(() => seal.read(creds), { code: 'SEEDED_SEAL_CREDENTIAL_MISSING' });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('without a seal seed nothing is rendered or created', async () => {
  const dir = tmp(), creds = path.join(dir, 'c'), output = path.join(dir, 'o');
  try {
    credentials.seed(creds);
    fs.mkdirSync(path.join(output, 'seal'), { recursive: true });
    assert.equal(seal.render({ output, credentials: creds, l: plan.layout(), postgres: {}, write: render.write }), null);
    assert.ok(!fs.existsSync(path.join(output, 'seal')));
    assert.deepEqual(await seal.prepare({ admin: { query: async () => { throw new Error('no query'); } }, l: plan.layout(), credentials: creds }), { state: 'not-seeded', grants: [] });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the role document holds exactly the two connection strings, for the seal job only', () => {
  const dir = tmp(), creds = path.join(dir, 'c'), output = path.join(dir, 'o'), l = plan.layout();
  try {
    credentials.seed(creds); seal.seed(creds);
    assert.equal(seal.render({ output, credentials: creds, l, postgres: { host: 'postgres', port: 5432, database: 'nightscout_compose_test' }, write: render.write }), 2);
    assert.deepEqual(fs.readdirSync(path.join(output, 'seal')).sort(), ['ns_devicestatus_seal_owner_uri', 'ns_devicestatus_seal_uri']);
    const seeded = seal.read(creds), url = name => new URL(fs.readFileSync(path.join(output, 'seal', name), 'utf8').trim());
    assert.equal(url('ns_devicestatus_seal_uri').username, 'nsdemo_seal_operator');
    assert.equal(url('ns_devicestatus_seal_uri').password, seeded.seal_operator);
    assert.equal(url('ns_devicestatus_seal_owner_uri').username, 'nsdemo_seal_owner');
    assert.equal(url('ns_devicestatus_seal_owner_uri').password, seeded.seal_owner);
    // Rendering the full set of role documents leaves no seal credential in any other role's directory.
    const all = path.join(dir, 'all');
    render.render({ output: all, credentials: creds, postgres: { host: 'postgres', port: 5432, database: 'nightscout_compose_test' }, useAgent: false });
    for (const role of fs.readdirSync(all).filter(name => name !== 'seal')) {
      for (const file of fs.readdirSync(path.join(all, role), { recursive: true })) {
        const full = path.join(all, role, file);
        if (!fs.statSync(full).isFile()) continue;
        const text = fs.readFileSync(full, 'utf8');
        assert.ok(!text.includes(seeded.seal_owner) && !text.includes(seeded.seal_operator) && !/nsdemo_seal_/.test(text), role + '/' + file);
      }
    }
    assert.ok(fs.existsSync(path.join(all, 'seal', 'ns_devicestatus_seal_uri')));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('prepare creates both logins with the measured attributes and returns only the named grants, idempotently', async () => {
  const dir = tmp(), creds = path.join(dir, 'c'), l = plan.layout(), existing = new Set(), log = [];
  const admin = { query: async (sql, values) => {
    log.push(sql);
    if (/^SELECT 1 FROM pg_roles/.test(sql)) return { rowCount: existing.has(values[0]) ? 1 : 0 };
    const match = /^CREATE ROLE "([a-z_]+)"/.exec(sql);
    if (match) existing.add(match[1]);
    return { rowCount: 0 };
  } };
  try {
    credentials.seed(creds); seal.seed(creds);
    const prepared = await seal.prepare({ admin, l, credentials: creds });
    assert.equal(prepared.state, 'ready');
    log.push(...prepared.grants);
    const creates = log.filter(sql => /^CREATE ROLE/.test(sql));
    assert.equal(creates.length, 2);
    assert.match(creates[0], /^CREATE ROLE "nsdemo_seal_owner" LOGIN BYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD '[a-f0-9]{64}'$/);
    assert.match(creates[1], /^CREATE ROLE "nsdemo_seal_operator" LOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD '[a-f0-9]{64}'$/);
    // C6(3) as amended: the owner login joins the device-status owner role only (an earlier membership in the
    // table-owner role is cleared by the bootstrap's privilege reset, bootstrap.js resetPrivileges).
    const granted = log.filter(sql => /^GRANT/.test(sql));
    // The owner login's one grant is the membership; the device-status owner reads the storage-keys map; every other
    // grant names the operator.
    assert.deepEqual(granted.filter(sql => /nsdemo_seal_owner/.test(sql)), ['GRANT "nsdemo_devicestatus_owner" TO "nsdemo_seal_owner" WITH INHERIT TRUE, SET TRUE']);
    assert.deepEqual(granted.filter(sql => /TO "nsdemo_devicestatus_owner"$/.test(sql)), ['GRANT USAGE ON SCHEMA "nsdemo_storage_keys" TO "nsdemo_devicestatus_owner"',
      'GRANT SELECT (tenant_id,tenant_key) ON "nsdemo_storage_keys".storage_tenant_keys TO "nsdemo_devicestatus_owner"']);
    assert.ok(!granted.some(sql => /"nsdemo_owner"/.test(sql)), 'no grant names the table-owner role');
    for (const sql of granted.filter(sql => !/nsdemo_seal_owner|TO "nsdemo_devicestatus_owner"$/.test(sql))) assert.match(sql, /TO "nsdemo_seal_operator"$/);
    // No role gains membership in the owner role but the seal owner; the operator is never granted a role.
    assert.ok(!granted.some(sql => /^GRANT "[a-z_]+" TO "nsdemo_seal_operator"/.test(sql)));
    // A repeat creates nothing and issues the same grants.
    log.length = 0;
    const again = await seal.prepare({ admin, l, credentials: creds });
    assert.equal(log.filter(sql => /^CREATE ROLE/.test(sql)).length, 0);
    assert.deepEqual(again.grants.filter(sql => /^GRANT/.test(sql)), granted);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('addSeed (a deployment restored from before the seal logins): adds the seed once, never changes an existing one, refuses a partial one', () => {
  const dir = tmp(), creds = path.join(dir, 'c');
  try {
    credentials.seed(creds);
    const snapshot = () => JSON.stringify(fs.readdirSync(creds, { recursive: true }).filter(name => !/^seal(\/|$)/.test(name)).sort()
      .map(name => [name, fs.statSync(path.join(creds, name)).isFile() ? fs.readFileSync(path.join(creds, name), 'utf8') : null]));
    const before = snapshot();
    assert.equal(seal.read(creds), null);
    assert.deepEqual(seal.addSeed(creds), { seal: 'added' });
    const seeded = seal.read(creds);
    assert.deepEqual(Object.keys(seeded), ['seal_owner', 'seal_operator']);
    assert.deepEqual(seal.addSeed(creds), { seal: 'present' });
    assert.deepEqual(seal.read(creds), seeded);
    // No staging directory is left, and no other role's seed moved.
    assert.deepEqual(fs.readdirSync(creds).filter(name => name.startsWith('.seal-')), []);
    assert.equal(snapshot(), before);
    fs.rmSync(path.join(creds, 'seal', 'seal_operator'));
    assert.throws(() => seal.addSeed(creds), /SEEDED_SEAL_CREDENTIAL_MISSING/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
