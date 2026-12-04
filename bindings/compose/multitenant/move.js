#!/usr/bin/env node
'use strict';

// The legacy move of one cohort as one operator command (core contracts C6(3) and C6(5)):
//   1. enroll every cohort tenant through the controller (POST /v1/migration/tenants/{id}/enroll on the
//      admin listener; enroll provisions the tenant, so it must come first);
//   2. load the cohort (POST /v1/migration/cohort/load { tenants }), unless --no-load.
// Any refusal stops before the next phase. Every phase is safe to repeat: enroll with the same values
// answers "already enrolled". There is no granting step: restore authority is per deployment and per
// operator role (C6(5), ruled 2026-12-01), so core admits the migration role's load window for every
// tenant that has no revocation (an inactive authority row); a revoked tenant's load is refused by core.
//
// Usage (anywhere that reaches the admin listener; the command holds no database credential):
//   NS_MOVE_ADMIN_URL=http://admin:<port> node deploy/multitenant/move.js <cohort.json> [--no-load]
// cohort.json: { "cohort": "<label>", "tenants": [{ "tenant": "<uuid>", "hostname": "...",
//   "legacyUpstream": "https://...", "source"?: "...", "activity"?: "active|paused|suspended" }] }
const fs = require('node:fs'), http = require('node:http'), https = require('node:https');
const fail = (code, detail) => Object.assign(new Error(code + (detail ? ': ' + detail : '')), { code, ...(detail ? { detail } : {}) });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const COHORT = /^[A-Za-z0-9_.-]{1,64}$/;
const ENROLL_FIELDS = ['hostname', 'legacyUpstream', 'source', 'activity'];

function validate (plan) {
  if (!plan || typeof plan !== 'object' || !COHORT.test(plan.cohort || '') || !Array.isArray(plan.tenants) || !plan.tenants.length) throw fail('MOVE_COHORT_INVALID');
  const seen = new Set();
  for (const row of plan.tenants) {
    if (!row || !UUID.test(row.tenant || '') || seen.has(row.tenant) || typeof row.hostname !== 'string' || typeof row.legacyUpstream !== 'string' ||
        Object.keys(row).some(key => key !== 'tenant' && !ENROLL_FIELDS.includes(key))) throw fail('MOVE_COHORT_INVALID', row && row.tenant);
    seen.add(row.tenant);
  }
  return plan;
}

// post(path, body) -> { status, body }.
async function move (plan, { post, load = true, log = () => {} }) {
  validate(plan);
  const tenants = plan.tenants.map(row => row.tenant);
  for (const row of plan.tenants) {
    const input = { cohort: plan.cohort };
    for (const key of ENROLL_FIELDS) if (row[key] !== undefined) input[key] = row[key];
    const res = await post('/v1/migration/tenants/' + row.tenant + '/enroll', input);
    log({ phase: 'enroll', tenant: row.tenant, status: res.status, ok: res.body?.ok === true });
    if (res.status !== 200 || res.body?.ok !== true) throw fail('MOVE_ENROLL_REFUSED', row.tenant);
  }
  if (!load) return { state: 'enrolled', tenants: tenants.length };
  const res = await post('/v1/migration/cohort/load', { tenants });
  log({ phase: 'load', status: res.status, ok: res.body?.ok === true });
  if (res.status !== 200 || res.body?.ok !== true) throw fail('MOVE_LOAD_NOT_OK', (res.body?.checked || []).filter(row => !row.ok).map(row => row.name).join(','));
  return { state: 'loaded', tenants: tenants.length };
}

// One JSON POST over node:http/node:https (as core's admin-transport.js), not the global fetch: fetch's undici
// headersTimeout (300 s) ended the cohort load, which answers only when every tenant has loaded. One timer of
// timeoutMs covers the whole request; on expiry the request is destroyed and the call fails MOVE_ADMIN_TIMEOUT.
// A transport error keeps its own code (ECONNRESET, ECONNREFUSED, ...).
function httpPost (adminUrl, timeoutMs = 3600000) {
  const base = new URL(adminUrl);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.pathname !== '/' || base.search || base.hash) throw fail('MOVE_ADMIN_URL_INVALID');
  const client = base.protocol === 'https:' ? https : http;
  return (path, body) => new Promise((resolve, reject) => {
    const bytes = Buffer.from(JSON.stringify(body));
    let settled = false, timer = null;
    const settle = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); fn(value); };
    const transport = error => settle(reject, fail(error.code || 'MOVE_ADMIN_TRANSPORT', error.message));
    const req = client.request(new URL(path, base), { method: 'POST', agent: false,
      headers: { 'content-type': 'application/json', 'content-length': bytes.length } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', transport);
      res.on('end', () => {
        let parsed = null; try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { parsed = null; }
        settle(resolve, { status: res.statusCode, body: parsed });
      });
    });
    timer = setTimeout(() => { settle(reject, fail('MOVE_ADMIN_TIMEOUT', path)); req.destroy(); }, timeoutMs);
    req.on('error', transport);
    req.end(bytes);
  });
}

if (require.main === module) {
  const args = process.argv.slice(2), file = args.find(arg => !arg.startsWith('--'));
  Promise.resolve().then(() => {
    if (!file || args.some(arg => arg.startsWith('--') && arg !== '--no-load')) throw fail('MOVE_USAGE', 'move.js <cohort.json> [--no-load]');
    const plan = JSON.parse(fs.readFileSync(file, 'utf8'));
    return move(plan, { post: httpPost(process.env.NS_MOVE_ADMIN_URL || ''),
      load: !args.includes('--no-load'), log: event => console.error(JSON.stringify(event)) });
  }).then(result => console.log(JSON.stringify(result)))
    .catch(error => { console.error(JSON.stringify({ code: error.code || 'MOVE_FAILED', ...(error.detail ? { detail: error.detail } : {}) })); process.exitCode = 1; });
}
module.exports = { move, validate, httpPost };
