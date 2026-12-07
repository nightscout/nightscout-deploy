'use strict';
// vcpool identity (vcpool.js): nothing without a vcpool seed; with one, three connection files carrying the one vcpool
// login and the token in the role document, and a decrypt-only Vault token.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const vcpool = require('./vcpool'), credentials = require('./credentials'), render = require('./render');

function lab () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-vcpool-')), creds = path.join(dir, 'credentials'), output = path.join(dir, 'out');
  credentials.seed(creds);
  return { dir, creds, output, postgres: { host: 'postgres', port: 5432, database: 'nightscout_compose_test' } };
}

test('without a vcpool seed: read is null, render writes nothing, vault is a no-op', async () => {
  const { dir, creds, output, postgres } = lab();
  try {
    assert.equal(vcpool.read(creds), null);
    assert.equal(vcpool.render({ output, credentials: creds, postgres, write: render.write }), null);
    assert.equal(fs.existsSync(path.join(output, 'vcpool')), false);
    assert.deepEqual(await vcpool.vault({ credentials: creds,
      request: async () => { throw new Error('no Vault call expected'); }, rootToken: 'unused' }), { vcpool: 'not-seeded' });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('with a vcpool seed: the role document carries the one vcpool login, and the token decrypts only', async () => {
  const { dir, creds, output, postgres } = lab(), plan = require('./config');
  try {
    vcpool.seed(creds);
    const seeded = vcpool.read(creds);
    assert.equal(vcpool.render({ output, credentials: creds, postgres, write: render.write }), 4);
    const doc = name => fs.readFileSync(path.join(output, 'vcpool', name), 'utf8').trim();
    for (const name of ['ns_vcpool_secrets_pg', 'ns_vcpool_activity_pg', 'ns_vcpool_definitions_pg']) {
      const url = new URL(doc(name));
      assert.equal(url.username, plan.LOGINS.vcpool, name);
      assert.equal(url.password, seeded.postgres.vcpool, name);
    }
    assert.equal(doc('vcpool-token'), seeded.token);
    // Core's own vcpool settings reader accepts the document.
    const settings = require('../../lib/server/serve/deployment-settings');
    const value = settings.configuration('vcpool', settings.withSecrets({ NS_SECRETS_DIR: path.join(output, 'vcpool'), NS_VCPOOL_API_URL: 'http://api:1337', NS_VCPOOL_ALLOW_HOSTS: 'nightscout-upstream', NS_VAULT_ADDR: 'https://vault:8200' }));
    assert.equal(value.api.url, 'http://api:1337');
    // Vault refuses the lookup of an unknown token id; only then is the token created.
    const vault = [], absent = Object.assign(new Error('BOOTSTRAP_VAULT_REFUSED'), { code: 'BOOTSTRAP_VAULT_REFUSED' });
    const result = await vcpool.vault({ credentials: creds, rootToken: 'root',
      request: async (resource, body) => { vault.push([resource, body]); if (resource === 'auth/token/lookup') throw absent; return {}; } });
    assert.deepEqual(result, { vcpool: 'ready', tokenCreated: true });
    assert.deepEqual(vault.map(v => v[0]), ['sys/policies/acl/nightscout_vcpool', 'auth/token/lookup', 'auth/token/create']);
    assert.equal(vault[0][1].policy, 'path "nightscout_transit/decrypt/tenant-data-*" { capabilities = ["update"] }');
    assert.deepEqual(vault[2][1].policies, ['nightscout_vcpool']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
