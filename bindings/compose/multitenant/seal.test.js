'use strict';
// The device-status seal job's logins (seal.js): seeding and the role document. What the two logins can do against a
// real PostgreSQL is provisioning.integration.test.js.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const seal = require('./seal'), credentials = require('./credentials'), render = require('./render');
const plan = require('./config');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ns-seal-'));

test('the seal logins are their own, so no serving role\'s seed or document carries them', () => {
  assert.deepEqual(seal.KINDS.map(kind => plan.LOGINS[kind]), ['ns_seal_owner', 'ns_seal_operator']);
  assert.ok(!plan.BASE_LOGINS.some(kind => seal.KINDS.includes(kind)));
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

test('without a seal seed nothing is rendered', () => {
  const dir = tmp(), creds = path.join(dir, 'c'), output = path.join(dir, 'o');
  try {
    credentials.seed(creds);
    fs.mkdirSync(path.join(output, 'seal'), { recursive: true });
    assert.equal(seal.render({ output, credentials: creds, postgres: {}, write: render.write }), null);
    assert.ok(!fs.existsSync(path.join(output, 'seal')));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the role document holds exactly the two connection strings, for the seal job only', () => {
  const dir = tmp(), creds = path.join(dir, 'c'), output = path.join(dir, 'o');
  try {
    credentials.seed(creds); seal.seed(creds);
    assert.equal(seal.render({ output, credentials: creds, postgres: { host: 'postgres', port: 5432, database: 'nightscout_compose_test' }, write: render.write }), 2);
    assert.deepEqual(fs.readdirSync(path.join(output, 'seal')).sort(), ['ns_devicestatus_seal_owner_uri', 'ns_devicestatus_seal_uri']);
    const seeded = seal.read(creds), url = name => new URL(fs.readFileSync(path.join(output, 'seal', name), 'utf8').trim());
    assert.equal(url('ns_devicestatus_seal_uri').username, 'ns_seal_operator');
    assert.equal(url('ns_devicestatus_seal_uri').password, seeded.seal_operator);
    assert.equal(url('ns_devicestatus_seal_owner_uri').username, 'ns_seal_owner');
    assert.equal(url('ns_devicestatus_seal_owner_uri').password, seeded.seal_owner);
    // Rendering the full set of role documents leaves no seal credential in any other role's directory.
    const all = path.join(dir, 'all');
    render.render({ output: all, credentials: creds, postgres: { host: 'postgres', port: 5432, database: 'nightscout_compose_test' }, useAgent: false });
    for (const role of fs.readdirSync(all).filter(name => name !== 'seal')) {
      for (const file of fs.readdirSync(path.join(all, role), { recursive: true })) {
        const full = path.join(all, role, file);
        if (!fs.statSync(full).isFile()) continue;
        const text = fs.readFileSync(full, 'utf8');
        assert.ok(!text.includes(seeded.seal_owner) && !text.includes(seeded.seal_operator) && !/ns_seal_/.test(text), role + '/' + file);
      }
    }
    assert.ok(fs.existsSync(path.join(all, 'seal', 'ns_devicestatus_seal_uri')));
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
