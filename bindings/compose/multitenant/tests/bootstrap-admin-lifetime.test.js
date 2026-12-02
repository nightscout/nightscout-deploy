'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const Module = require('node:module');
const { setImmediate } = require('node:timers/promises');

for (const finishFails of [false, true]) {
  test(`bootstrap closes the admin client after registry completion ${finishFails ? 'rejects' : 'succeeds'}`, async t => {
    const output = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-bootstrap-lifetime-'));
    t.after(() => fs.rmSync(output, {recursive: true, force: true}));
    t.mock.method(globalThis, 'fetch', async () => ({ok: true, json: async () => ({})}));

    const events = [];
    const finishError = new Error('registry finish refused');
    class Client {
      async connect() { this.open = true; }
      async query() {
        assert.ok(this.open, 'query after admin close');
        return {rows: []};
      }
      async end() { this.open = false; events.push('close'); }
    }
    // The Vault step runs while the admin client is still open (converge); the client closes after it settles.
    async function finish() {
      events.push('finish-start');
      await setImmediate();
      events.push('finish-settled');
      if (finishFails) throw finishError;
      return {state: 'complete'};
    }
    // Exercise bootstrap's real try/finally with only its external setup ports replaced.
    const modules = {
      pg: {Client},
      './config': {layout: () => ({roles: {}, namespaces: {}}), loginRoleKinds: () => [], NOLOGIN_ROLE_KINDS: [], quote: String, nativeSelection: () => ({}), catalogues: () => ({}), grants: () => []},
      './evaluator-workers': {selection: () => undefined},
      './clinical-isolation': {grants: () => []},
      '../../lib/migrations/postgres': {run: async () => {}},
      '../../lib/storage/lean-storage-keys': {catalogue: {}},
      '../../lib/management-sessions/authority': {grants: () => ({authorityOwner: [], issuer: []})},
      './output-grants': {outputGrants: () => async () => {}},
      '../../lib/trusted-worker/policy-check': {assertTrustedPolicies: async () => {}},
      // Once-per-deployment verification (core C6(1)); its own suites cover it.
      '../../lib/migrations/deployment-verification': {verify: async () => {}},
      '../../lib/server/serve/deployment-settings': {evaluator: () => ({consumer: 'evaluator-fixture'})},
      './credentials': {read: () => ({postgres: {}, vault: {}})},
      './registry-bootstrap': {ensure: finish},
      // vcpool identities (vcpool.js): not seeded in this fixture.
      './vcpool': {prepare: async ({admin}) => { await admin.query(); return {state: 'not-seeded', grants: []}; },
        vault: async () => { events.push('vcpool'); return {vcpool: 'not-seeded'}; }},
      // The migration and seal identities: not seeded in this fixture.
      './migration': {prepare: async () => ({state: 'not-seeded', grants: []})},
      './seal': {prepare: async () => ({state: 'not-seeded', grants: []})}
    };
    const file = require.resolve('../bootstrap');
    const loaded = new Module(file, module);
    loaded.filename = file;
    loaded.require = name => Object.hasOwn(modules, name) ? modules[name] : require(name);
    loaded._compile(fs.readFileSync(file, 'utf8'), file);
    const result = loaded.exports.bootstrap({
      output, credentials: '/fixture-credentials', vault: {origin: 'https://fixture.invalid'}, pg: {pathname: '/fixture', toString: () => ''}
    });
    if (finishFails) await assert.rejects(result, error => error === finishError);
    else assert.equal((await result).state, 'synthetic-infrastructure-ready');
    assert.deepEqual(events, finishFails ? ['finish-start', 'finish-settled', 'close'] : ['finish-start', 'finish-settled', 'vcpool', 'close']);
  });
}
