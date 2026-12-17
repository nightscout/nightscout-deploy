'use strict';
// What the roles behind the binding's edge do with X-Forwarded-Host sent to them directly (README.md, diagnostic).
// Runs on the backend network and sends the headers straight to api (1337) and realtime (1339), as the binding edge
// does for its trusted peers (NS_EDGE_TRUSTED_PEERS), so the roles' own answer is visible without either hop.
//   node forwarded.js <roster.json> <out.json>
const fs = require('node:fs'), http = require('node:http');
const [rosterFile, outFile] = process.argv.slice(2);
const roster = JSON.parse(fs.readFileSync(rosterFile, 'utf8'));
const one = roster.tenants.find(r => [...(r.hosts || []), r.internalHost].includes('t-0001.internal'));
const two = roster.tenants.find(r => (r.hosts || []).includes('two.example.test'));
const get = (port, path, headers) => new Promise(resolve => {
  const req = http.get({ host: port === 1337 ? 'api' : 'realtime', port, path, headers, agent: false, timeout: 10000 }, res => {
    let b = ''; res.on('data', c => { b += c; }); res.on('end', () => {
      let code; try { const j = JSON.parse(b); code = j.code || j.error || j.message; } catch { code = /^0\{/.test(b) ? 'ENGINE_OPEN' : b.trim().slice(0, 60); }
      resolve({ status: res.statusCode, code });
    });
  });
  req.on('timeout', () => req.destroy(new Error('TIMEOUT'))); req.on('error', e => resolve({ status: 0, code: e.code || e.message }));
});
const cases = [
  ['one: Host internal, no X-Forwarded-*', one, { host: 't-0001.internal' }],
  ['one: Host internal, X-Forwarded-Host public, X-Forwarded-Proto https', one, { host: 't-0001.internal', 'x-forwarded-host': 'one.example.test', 'x-forwarded-proto': 'https' }],
  ['two: Host public, X-Forwarded-Host same public, X-Forwarded-Proto https', two, { host: 'two.example.test', 'x-forwarded-host': 'two.example.test', 'x-forwarded-proto': 'https' }],
  ['one: Host internal, X-Forwarded-Host = two (another tenant\'s registered name)', one, { host: 't-0001.internal', 'x-forwarded-host': 'two.example.test' }]
];
(async () => {
  const rows = [];
  for (const [label, t, headers] of cases) {
    const rest = await get(1337, '/api/v1/entries.json?count=1&token=' + encodeURIComponent(t.dataToken), headers);
    const socket = await get(1339, '/socket.io/?EIO=4&transport=polling', headers);
    rows.push({ case: label, rest, realtimeHandshake: socket });
  }
  fs.writeFileSync(outFile, JSON.stringify(rows, null, 2) + '\n');
  for (const r of rows) console.log(`${r.case} | api ${r.rest.status} ${r.rest.code || ''} | realtime ${r.realtimeHandshake.status} ${r.realtimeHandshake.code || ''}`);
})();
