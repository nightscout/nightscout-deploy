'use strict';
// Offline render check for the device-status seal job (lib/ns/seal.libsonnet; core C1(3), C6(3), C7(9)): the hourly CronJob,
// its two Secret references, the provision mount, and the invariant that fails when any of it is broken.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), { spawnSync } = require('node:child_process');
const { checks, manifests } = require('./invariants');
const root = path.resolve(__dirname, '..'), inputs = JSON.parse(fs.readFileSync(path.join(root, 'environments/synthetic/inputs.json')));
function render (suffix = '') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-k8s-seal-'));
  try {
    fs.mkdirSync(path.join(dir, 'environments/test'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'jsonnetfile.json'), '{"version":1,"dependencies":[],"legacyImports":true}');
    fs.copyFileSync(path.join(root, 'environments/synthetic/spec.json'), path.join(dir, 'environments/test/spec.json'));
    fs.writeFileSync(path.join(dir, 'environments/test/main.jsonnet'), `local ns=import ${JSON.stringify(path.join(root, 'lib/ns/nightscout.libsonnet'))};ns.new(${JSON.stringify(inputs)})${suffix}`);
    const r = spawnSync('tk', ['eval', 'environments/test'], { cwd: dir, encoding: 'utf8', maxBuffer: 64 << 20 });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const value = render(), inventory = render('.inventory');
const clone = () => structuredClone(manifests(value));
const failures = all => checks(all, inventory, path.join(root, '..', 'compose'), {}).find(r => r.name === 'seal-job').failures;
const cron = all => all.find(m => m.kind === 'CronJob');

test('the CronJob: hourly at minute 17, one run at a time, deadlines under the period, core command with the lifecycle namespace', () => {
  const all = clone(), job = cron(all);
  assert.deepEqual(failures(all), []);
  assert.equal(job.spec.schedule, '17 * * * *');
  assert.equal(job.spec.concurrencyPolicy, 'Forbid');
  assert.equal(job.spec.startingDeadlineSeconds, 1800);
  assert.equal(job.spec.jobTemplate.spec.activeDeadlineSeconds, 1800);
  assert.equal(job.spec.jobTemplate.spec.backoffLimit, 0);
  const c = job.spec.jobTemplate.spec.template.spec.containers[0];
  assert.deepEqual(c.command, ['node', 'scripts/seal-devicestatus.js', 'nsdemo_devicestatus', 'nsdemo_control']);
  assert.deepEqual(c.env.map(e => [e.name, e.valueFrom.secretKeyRef.name, e.valueFrom.secretKeyRef.key]), [
    ['NS_DEVICESTATUS_SEAL_URI', 'ns-config-seal', 'ns_devicestatus_seal_uri'], ['NS_DEVICESTATUS_SEAL_OWNER_URI', 'ns-config-seal', 'ns_devicestatus_seal_owner_uri']]);
  // The decorated job carries the binding's identity and the app image, like every workload.
  assert.equal(job.metadata.annotations['nightscout.org/source-commit'], inventory.sourceCommit);
  assert.equal(c.image, inventory.images.app);
  assert.equal(inventory.workloads['devicestatus-seal'].kind, 'CronJob');
  assert.deepEqual(inventory.workloads['devicestatus-seal'].secrets, ['ns-config-seal', 'ns-config-seal']);
});

test('the Compose loop runs at the same minute', () => {
  const loop = path.join(root, '..', 'compose', 'multitenant', 'seal-loop.js');
  assert.match(fs.readFileSync(loop, 'utf8'), /^const MINUTE = 17;/m);
});

test('the invariant is red when the schedule, policy, deadlines, command or Secret isolation is broken', () => {
  const mutate = (fn, pattern) => {
    const all = clone(); fn(all, cron(all));
    const found = failures(all);
    assert.ok(found.some(f => pattern.test(f)), pattern + ' not in ' + JSON.stringify(found));
  };
  for (const schedule of ['0 * * * *', '5 * * * *', '45 * * * *', '17 */2 * * *']) mutate((a, j) => { j.spec.schedule = schedule; }, /schedule/);
  mutate((a, j) => { j.spec.concurrencyPolicy = 'Allow'; }, /Forbid/);
  mutate((a, j) => { delete j.spec.startingDeadlineSeconds; }, /startingDeadlineSeconds/);
  mutate((a, j) => { delete j.spec.jobTemplate.spec.activeDeadlineSeconds; }, /activeDeadlineSeconds/);
  mutate((a, j) => { j.spec.jobTemplate.spec.template.spec.containers[0].command.pop(); }, /command/);
  mutate((a, j) => { j.spec.jobTemplate.spec.template.spec.containers[0].env.pop(); }, /seal job takes exactly|NS_DEVICESTATUS_SEAL_OWNER_URI/);
  mutate(all => { all.find(m => m.kind === 'Deployment' && m.metadata.name === 'api').spec.template.spec.volumes.push({ name: 'x', secret: { secretName: 'ns-config-seal' } }); }, /api.*ns-config-seal/);
  mutate(all => { all.find(m => m.kind === 'Deployment' && m.metadata.name === 'admin').spec.template.spec.volumes.push({ name: 'y', secret: { secretName: 'ns-credentials-seal' } }); }, /ns-credentials-seal/);
  mutate(all => { const p = all.find(m => m.kind === 'NetworkPolicy' && m.metadata.name === 'postgres-from-app'); p.spec.ingress[0].from = p.spec.ingress[0].from.filter(f => f.podSelector.matchLabels['app.kubernetes.io/component'] !== 'devicestatus-seal'); }, /PostgreSQL ingress/);
});

test('the provision Job mounts the seal credentials in its bootstrap container only, and no serving role gets a seal document', () => {
  const all = clone(), provision = all.find(m => m.kind === 'Job' && m.metadata.name === 'provision').spec.template.spec;
  const bootstrap = provision.initContainers.find(c => c.name === 'bootstrap');
  assert.deepEqual(bootstrap.volumeMounts.find(v => v.name === 'credentials-seal'), { name: 'credentials-seal', mountPath: '/run/ns-credentials/seal', readOnly: true });
  assert.equal(provision.volumes.find(v => v.name === 'credentials-seal').secret.secretName, 'ns-credentials-seal');
  for (const w of all.filter(m => ['Deployment', 'StatefulSet'].includes(m.kind))) {
    // (not the vault Pod's `unseal` sidecar, which is Vault's own unseal key and has no relation to the device-status seal)
    assert.ok(!/(?<!un)seal/.test(JSON.stringify(w.spec.template.spec)), w.metadata.name);
  }
});
