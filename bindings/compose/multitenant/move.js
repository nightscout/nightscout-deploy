#!/usr/bin/env node
'use strict';

// The legacy move of one cohort as one operator command (core contracts C6(3), ruled 2026-12-01):
//   1. enroll every cohort tenant through the controller (POST /v1/migration/tenants/{id}/enroll on the
//      admin listener; enroll provisions the tenant, so it must come first);
//   2. give the migration role restore authority for the whole cohort in ONE commission-restore call
//      (NS_COMMISSION_ROLE=migration, NS_COMMISSION_TENANTS=<cohort>), which keeps its refusals: an
//      existing revocation (RESTORE_COMMISSION_REVOKED) or a tenant that is not active stops the cohort;
//   3. load the cohort (POST /v1/migration/cohort/load { tenants }), unless --no-load.
// Any refusal stops before the next phase; nothing is loaded without the cohort's authority. Every phase
// is safe to repeat: enroll with the same values answers "already enrolled", and commissioning leaves
// existing active rows alone. No serving identity takes part in granting the authority.
//
// Usage (inside the bootstrap service's environment, which holds the DDL operator's connection):
//   NS_MOVE_ADMIN_URL=http://admin:<port> node deploy/multitenant/move.js <cohort.json> [--no-load]
// cohort.json: { "cohort": "<label>", "tenants": [{ "tenant": "<uuid>", "hostname": "...",
//   "legacyUpstream": "https://...", "source"?: "...", "activity"?: "active|paused|suspended" }] }
const fs = require('node:fs');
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

// post(path, body) -> { status, body }; commission(tenants) -> result, throws a coded refusal.
async function move (plan, { post, commission, load = true, log = () => {} }) {
  validate(plan);
  const tenants = plan.tenants.map(row => row.tenant);
  for (const row of plan.tenants) {
    const input = { cohort: plan.cohort };
    for (const key of ENROLL_FIELDS) if (row[key] !== undefined) input[key] = row[key];
    const res = await post('/v1/migration/tenants/' + row.tenant + '/enroll', input);
    log({ phase: 'enroll', tenant: row.tenant, status: res.status, ok: res.body?.ok === true });
    if (res.status !== 200 || res.body?.ok !== true) throw fail('MOVE_ENROLL_REFUSED', row.tenant);
  }
  const commissioned = await commission(tenants);
  log({ phase: 'commission', tenants: tenants.length });
  if (!load) return { state: 'enrolled-and-commissioned', tenants: tenants.length, commissioned };
  const res = await post('/v1/migration/cohort/load', { tenants });
  log({ phase: 'load', status: res.status, ok: res.body?.ok === true });
  if (res.status !== 200 || res.body?.ok !== true) throw fail('MOVE_LOAD_NOT_OK', (res.body?.checked || []).filter(row => !row.ok).map(row => row.name).join(','));
  return { state: 'loaded', tenants: tenants.length, commissioned };
}

function httpPost (adminUrl, timeoutMs = 3600000) {
  const base = new URL(adminUrl);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.pathname !== '/' || base.search || base.hash) throw fail('MOVE_ADMIN_URL_INVALID');
  return async (path, body) => {
    const res = await fetch(new URL(path, base), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    let parsed = null; try { parsed = await res.json(); } catch { parsed = null; }
    return { status: res.status, body: parsed };
  };
}

function commissionMigration (options) {
  return tenants => require('./commission-restore').commission(options, { NS_COMMISSION_ROLE: 'migration', NS_COMMISSION_TENANTS: tenants.join(',') });
}

if (require.main === module) {
  const args = process.argv.slice(2), file = args.find(arg => !arg.startsWith('--'));
  Promise.resolve().then(() => {
    if (!file || args.some(arg => arg.startsWith('--') && arg !== '--no-load')) throw fail('MOVE_USAGE', 'move.js <cohort.json> [--no-load]');
    const plan = JSON.parse(fs.readFileSync(file, 'utf8'));
    return move(plan, { post: httpPost(process.env.NS_MOVE_ADMIN_URL || ''), commission: commissionMigration(require('./bootstrap').input()),
      load: !args.includes('--no-load'), log: event => console.error(JSON.stringify(event)) });
  }).then(result => console.log(JSON.stringify(result)))
    .catch(error => { console.error(JSON.stringify({ code: error.code || 'MOVE_FAILED', ...(error.detail ? { detail: error.detail } : {}) })); process.exitCode = 1; });
}
module.exports = { move, validate, httpPost, commissionMigration };
