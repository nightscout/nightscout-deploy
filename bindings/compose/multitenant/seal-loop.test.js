'use strict';
// The Compose seal service's loop (seal-loop.js): schedule, command, credentials handed to the child only.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
process.env.NS_STORAGE_KEYS_NAMESPACE = 'nsdemo_storage_keys';
const loop = require('./seal-loop');
const at = iso => Date.parse(iso);

test('the minute is hourly, not :00 and not a multiple of 5, and starts are the next hh:17 UTC', () => {
  assert.ok(loop.MINUTE > 0 && loop.MINUTE < 60 && loop.MINUTE % 5 !== 0);
  assert.equal(loop.nextStart(at('2026-12-01T10:00:00Z')), at('2026-12-01T10:17:00Z'));
  assert.equal(loop.nextStart(at('2026-12-01T10:16:59.999Z')), at('2026-12-01T10:17:00Z'));
  assert.equal(loop.nextStart(at('2026-12-01T10:17:00Z')), at('2026-12-01T11:17:00Z'));
  assert.equal(loop.nextStart(at('2026-12-01T23:50:00Z')), at('2026-12-02T00:17:00Z'));
});

test('the command is core\'s job with the devicestatus and lifecycle namespaces', () => {
  assert.deepEqual(loop.command(), ['scripts/seal-devicestatus.js', 'nsdemo_devicestatus', 'nsdemo_control']);
});

test('connections: both files, neither (not seeded), never one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-seal-loop-'));
  try {
    assert.equal(loop.connections({ NS_SEAL_CONFIG_DIR: dir }), null);
    fs.writeFileSync(path.join(dir, 'ns_devicestatus_seal_uri'), 'postgres://a:b@h/d\n');
    assert.throws(() => loop.connections({ NS_SEAL_CONFIG_DIR: dir }), { code: 'SEAL_CONFIGURATION_INCOMPLETE' });
    fs.writeFileSync(path.join(dir, 'ns_devicestatus_seal_owner_uri'), 'postgres://c:d@h/d\n');
    assert.deepEqual(loop.connections({ NS_SEAL_CONFIG_DIR: dir }), { NS_DEVICESTATUS_SEAL_URI: 'postgres://a:b@h/d', NS_DEVICESTATUS_SEAL_OWNER_URI: 'postgres://c:d@h/d' });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a run passes the two connection strings to the child alone and returns its exit status (a failed run is nonzero)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-seal-loop-'));
  try {
    fs.writeFileSync(path.join(dir, 'ns_devicestatus_seal_uri'), 'postgres://a:b@h/d\n');
    fs.writeFileSync(path.join(dir, 'ns_devicestatus_seal_owner_uri'), 'postgres://c:d@h/d\n');
    const script = path.join(dir, 'child.js');
    fs.writeFileSync(script, `const e=process.env;const ok=e.NS_DEVICESTATUS_SEAL_URI==='postgres://a:b@h/d'&&e.NS_DEVICESTATUS_SEAL_OWNER_URI==='postgres://c:d@h/d'&&!('LEAK' in e);
      console.log(JSON.stringify({nextDayPartition:false}));process.exit(ok?Number(process.argv[2]):99);`);
    const env = { PATH: process.env.PATH, NS_SEAL_CONFIG_DIR: dir, LEAK: 'x' };
    assert.equal(await loop.run(env, [script, '0']), 0);
    assert.equal(await loop.run(env, [script, '1']), 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('unseeded, the service says so and exits 0 without looping', async () => {
  assert.equal(await loop.main([], { NS_SEAL_CONFIG_DIR: '/nonexistent' }), 0);
  await assert.rejects(loop.main(['--bogus'], {}), { code: 'SEAL_LOOP_USAGE' });
});
