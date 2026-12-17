'use strict';
// The roles' TRUST_PROXY (networks.js trustProxy; compose.yaml reads NS_TRUST_PROXY from the prepared .env).
const { test } = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const networks = require('./networks');

test('TRUST_PROXY is the pinned backend subnet, else the private ranges of the internal backend network', () => {
  assert.equal(networks.trustProxy(networks.select('10.217.17.0/24', '10.217.18.0/24'), {}), '10.217.17.0/24');
  assert.equal(networks.trustProxy(null, {}), networks.PRIVATE_RANGES);
});
test('NS_TRUST_PROXY overrides; only addresses, CIDRs or false', () => {
  assert.equal(networks.trustProxy(null, { NS_TRUST_PROXY: ' 10.0.0.5, 10.1.0.0/16 ' }), '10.0.0.5,10.1.0.0/16');
  assert.equal(networks.trustProxy(null, { NS_TRUST_PROXY: 'false' }), 'false');
  for (const bad of ['', 'true', '2', 'loopback', 'edge.example.test', '10.0.0.0/33', '10.0.0.1/8/8']) {
    assert.throws(() => networks.trustProxy(null, { NS_TRUST_PROXY: bad }), /COMPOSE_NETWORK_INVALID/, bad);
  }
});
test('the serving environment and the ui carry TRUST_PROXY from the prepared setting, required', () => {
  const text = fs.readFileSync(path.join(__dirname, 'compose.yaml'), 'utf8');
  const serving = text.slice(text.indexOf('x-serving-env:'), text.indexOf('services:'));
  assert.match(serving, /TRUST_PROXY: \$\{NS_TRUST_PROXY:\?/);
  const ui = text.slice(text.indexOf('\n  ui:'), text.indexOf('\n  nginx:'));
  assert.match(ui, /TRUST_PROXY: \$\{NS_TRUST_PROXY:\?/);
  assert.doesNotMatch(text, /NS_TENANT_RESOLUTION|NS_TRUSTED_PEERS/);
});
