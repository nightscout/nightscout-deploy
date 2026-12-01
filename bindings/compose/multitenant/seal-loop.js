'use strict';

// The device-status seal service (core C1(3) as amended 2026-11-30, C6(3) "device-status seal job"): one looping
// service that runs core's job hourly, as the Kubernetes CronJob does (kubernetes/lib/ns/seal.libsonnet):
//   node scripts/seal-devicestatus.js <devicestatus namespace> <lifecycle namespace>
// with NS_DEVICESTATUS_SEAL_URI (the seal operator) and NS_DEVICESTATUS_SEAL_OWNER_URI (the seal owner), both read from the
// service's own role document (seal.js render; mounted at NS_SEAL_CONFIG_DIR, default /run/ns-config) and given to the
// child process alone. The minute is not :00 and not a multiple of 5 (C7(9)). Runs never overlap: the loop waits for a run to
// end before it computes the next start, and a run that overruns skips the starts it passed. A run that exits 1 (a failed
// tenant, or no partition for tomorrow: the JSON line's nextDayPartition is false) is logged and the next hour retries; the
// service stays up and serving readiness is unaffected (C1(3)). There is no metrics endpoint.
//
//   node seal-loop.js          loop forever (the Compose service)
//   node seal-loop.js --once   one run, exit with its status
const fs = require('node:fs'), path = require('node:path'), { spawn } = require('node:child_process');
const MINUTE = 17;
const HOUR_MS = 3600000;
const fail = code => Object.assign(new Error(code), { code });

// The start after `now`: the next hh:MINUTE:00 UTC.
function nextStart (now = Date.now()) {
  const hour = Math.floor(now / HOUR_MS) * HOUR_MS, at = hour + MINUTE * 60000;
  return at > now ? at : at + HOUR_MS;
}
// The argument list core's job takes, from the deployment layout.
function command (l = require('./config').layout()) {
  return ['scripts/seal-devicestatus.js', l.namespaces.devicestatus, l.namespaces.control];
}
// The two connection strings, or null when the deployment was not seeded for the seal job.
function connections (env = process.env) {
  const dir = env.NS_SEAL_CONFIG_DIR || '/run/ns-config';
  const read = name => { try { return fs.readFileSync(path.join(dir, name), 'utf8').trim() || null; } catch { return null; } };
  const operator = read('ns_devicestatus_seal_uri'), owner = read('ns_devicestatus_seal_owner_uri');
  if (!operator && !owner) return null;
  if (!operator || !owner) throw fail('SEAL_CONFIGURATION_INCOMPLETE');
  return { NS_DEVICESTATUS_SEAL_URI: operator, NS_DEVICESTATUS_SEAL_OWNER_URI: owner };
}
// One run in a child process: the job's stdout (its one JSON line) and stderr pass through. Resolves with the exit status.
function run (env = process.env, args = command()) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, args, { stdio: 'inherit', env: { PATH: env.PATH, NODE_ENV: env.NODE_ENV, NODE_EXTRA_CA_CERTS: env.NODE_EXTRA_CA_CERTS, ...connections(env) } });
    child.on('error', () => resolve(70));
    child.on('exit', (code, signal) => resolve(code ?? (signal ? 128 : 70)));
  });
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main (argv = process.argv.slice(2), env = process.env) {
  if (argv.some(arg => arg !== '--once')) throw fail('SEAL_LOOP_USAGE');
  if (!connections(env)) {
    process.stderr.write(JSON.stringify({ seal: 'not-seeded' }) + '\n');
    return 0;
  }
  if (argv.includes('--once')) return run(env);
  for (;;) {
    await sleep(nextStart() - Date.now());
    const status = await run(env);
    process.stdout.write(JSON.stringify({ sealRun: status === 0 ? 'ok' : 'failed', exit: status, at: new Date().toISOString() }) + '\n');
  }
}
if (require.main === module) main().then(code => { process.exitCode = code; }, error => { process.stderr.write(JSON.stringify({ error: error.code || 'SEAL_LOOP_FAILED' }) + '\n'); process.exitCode = 1; });
module.exports = { MINUTE, nextStart, command, connections, run, main };
