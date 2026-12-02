#!/usr/bin/env node
'use strict';
// Cold whole-deployment backup and restore for the Kubernetes binding: the Kubernetes counterpart of the
// Compose drills operator/drills/backup.sh and restore-deployment.sh, with the same contract. One unit (the
// PostgreSQL, Vault and provision-state claims and the deployment Secrets, taken together with every
// workload stopped), a manifest with digests and commits, refuse-to-overwrite, and nothing started by the
// restore. The snapshots are rendered by lib/ns/fixture.libsonnet (README, "Restore a cold synthetic fixture").
//
//   NS_KUBE_CONTEXT=<ctx> cold-backup.js backup <binding-inputs.json> <new-absolute-backup-directory> <snapshot-class>
//   NS_KUBE_CONTEXT=<ctx> cold-backup.js restore <backup-directory> <binding-inputs.json>
//
// <binding-inputs.json> is the operator's private input to ns.new() for the namespace in question: its namespace,
// runId, commits, images and `storage: {mode: 'existing-claim', claims: {postgres, vault, provisionState}}`.
//
// backup refuses unless the namespace belongs to the inputs' runId and every workload is stopped: Deployments and
// StatefulSets at zero replicas, CronJobs suspended, no active Job and no Pod that is not Succeeded or Failed. It
// snapshots the three claims, waits for readyToUse, sets each VolumeSnapshotContent to Retain (so deleting the
// namespace keeps the provider snapshot) and records its handle, then reads the PostgreSQL major version and the
// data-checksum setting with a short read-only Pod from the stopped postgres StatefulSet's template. It exports the
// deployment Secrets into a new 0700 directory (0600 files) and writes manifest.json. The directory is as sensitive
// as the deployment itself.
//
// restore takes an empty namespace only (owned by the inputs' runId; no Pod, claim, workload, snapshot or deployment
// Secret in it), the same source commit, image deploy commit and images (a restore, not an upgrade), and a manifest
// whose own digest and file digests match. It creates the Secrets, renders fixture.imported (a Retain
// VolumeSnapshotContent and a VolumeSnapshot per part) and fixture.claims (the claims the inputs name) and waits for
// the claims to bind. It starts nothing: the operator then applies the binding (stores, the provision Job, which
// unseals, migrates and rebinds Vault Kubernetes auth, then the roles).
//
// Retiring a backup: set the contents named in manifest.json `snapshots.parts.*.content` to deletionPolicy Delete and
// delete them; the CSI driver then deletes the provider snapshots. A restored namespace's imported contents are
// Retain: deleting them never deletes the backup's provider snapshots.
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const KIND = 'kubernetes-cold-backup', VERSION = 1;
const PARTS = ['postgres', 'vault', 'provisionState'];
const SECRET_NAMES = ['ns-postgres-password', 'ns-ca', 'ns-vault-tls', 'ns-signing-secret'];
const SECRET_PREFIXES = ['ns-config-', 'ns-credentials-'];
const RUN_LABEL = 'nightscout.org/run-id', BACKUP_LABEL = 'nightscout.org/cold-backup';
const LIB = path.resolve(__dirname, '../lib');
const READER = 'cold-backup-reader';

const refuse = (code, detail) => { process.stderr.write(code + (detail ? ': ' + detail : '') + '\n'); process.exit(1); };
const deploymentSecret = name => SECRET_NAMES.includes(name) || SECRET_PREFIXES.some(p => name.startsWith(p));
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
// Sorted keys: the manifest digest does not depend on key order.
const canonical = v => Array.isArray(v) ? '[' + v.map(canonical).join(',') + ']'
  : v && typeof v === 'object' ? '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}'
  : JSON.stringify(v);
const manifestDigest = m => sha256(canonical(Object.fromEntries(Object.entries(m).filter(([k]) => k !== 'digest'))));
const kebab = s => s.replace(/[A-Z]/g, c => '-' + c.toLowerCase());
const seconds = since => Math.round((Date.now() - since) / 10) / 100;
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function kube () {
  const context = process.env.NS_KUBE_CONTEXT;
  if (!context) refuse('KUBE_CONTEXT_REQUIRED', 'supply an explicit NS_KUBE_CONTEXT');
  const k = (args, input) => execFileSync('kubectl', ['--context', context, '--request-timeout=60s', ...args],
    { input: input === undefined ? undefined : JSON.stringify(input), encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['pipe', 'pipe', 'pipe'] });
  k.json = args => JSON.parse(k([...args, '-o', 'json']));
  k.maybe = args => { const out = k([...args, '--ignore-not-found', '-o', 'json']); return out.trim() ? JSON.parse(out) : null; };
  return k;
}

function readInputs (file) {
  let inputs;
  try { inputs = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { refuse('INPUTS_UNREADABLE', file); }
  const claims = inputs?.storage?.claims || {};
  if (inputs?.storage?.mode !== 'existing-claim' || !PARTS.every(p => typeof claims[p] === 'string' && claims[p]))
    refuse('INPUTS_STORAGE', "storage must be {mode: 'existing-claim', claims: {postgres, vault, provisionState}}");
  for (const key of ['namespace', 'runId', 'sourceCommit']) if (typeof inputs[key] !== 'string' || !inputs[key]) refuse('INPUTS_FIELD', key);
  if (typeof inputs?.images?.app !== 'string' || typeof inputs?.images?.postgres !== 'string') refuse('INPUTS_FIELD', 'images');
  return { namespace: inputs.namespace, runId: inputs.runId, sourceCommit: inputs.sourceCommit,
    deployCommit: inputs.imageDeployCommit || inputs.sourceCommit, bindingIdentity: inputs.bindingIdentity || null,
    images: { app: inputs.images.app, postgres: inputs.images.postgres },
    claims: Object.fromEntries(PARTS.map(p => [p, claims[p]])) };
}

function owned (k, inputs) {
  const ns = k.maybe(['get', 'namespace', inputs.namespace]);
  if (!ns) refuse('NAMESPACE_MISSING', inputs.namespace);
  if (ns.metadata.deletionTimestamp || ns.metadata.labels?.[RUN_LABEL] !== inputs.runId) refuse('NAMESPACE_OWNERSHIP', 'namespace run ownership does not match');
  return ns;
}

function render (code) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-cold-backup-'));
  try {
    fs.writeFileSync(path.join(dir, 'jsonnetfile.json'), '{"version":1,"dependencies":[],"legacyImports":true}');
    fs.writeFileSync(path.join(dir, 'r.jsonnet'), 'local f=import ' + JSON.stringify(path.join(LIB, 'ns/fixture.libsonnet')) + ';' + code);
    return JSON.parse(execFileSync('tk', ['eval', path.join(dir, 'r.jsonnet')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function stopped (k, namespace) {
  const running = [];
  for (const kind of ['deployments', 'statefulsets']) {
    for (const o of k.json(['get', kind, '-n', namespace]).items) {
      if ((o.spec.replicas ?? 1) !== 0 || (o.status?.replicas ?? 0) !== 0) running.push(kind + '/' + o.metadata.name);
    }
  }
  for (const o of k.json(['get', 'cronjobs', '-n', namespace]).items) if (o.spec.suspend !== true) running.push('cronjob/' + o.metadata.name + ' (not suspended)');
  for (const o of k.json(['get', 'jobs', '-n', namespace]).items) if ((o.status?.active ?? 0) > 0) running.push('job/' + o.metadata.name);
  for (const o of k.json(['get', 'pods', '-n', namespace]).items) {
    if (!['Succeeded', 'Failed'].includes(o.status?.phase)) running.push('pod/' + o.metadata.name);
  }
  return running;
}

// PG_VERSION and pg_controldata from the stopped postgres StatefulSet's own image, placement and pull secrets, with the
// PostgreSQL claim mounted read-only. A failed read is recorded as UNRECORDED, never a stop.
function postgresFacts (k, namespace, runId, claim, until) {
  try {
    const sts = k.json(['get', 'statefulset', 'postgres', '-n', namespace]);
    const spec = sts.spec.template.spec, container = spec.containers.find(c => c.name === 'postgres');
    const mount = container.volumeMounts.find(m => spec.volumes.find(v => v.name === m.name)?.persistentVolumeClaim);
    const pgdata = (container.env || []).find(e => e.name === 'PGDATA')?.value || mount.mountPath;
    const pod = { apiVersion: 'v1', kind: 'Pod', metadata: { name: READER, namespace, labels: { [RUN_LABEL]: runId } },
      spec: { restartPolicy: 'Never', automountServiceAccountToken: false,
        ...Object.fromEntries(['affinity', 'nodeSelector', 'tolerations', 'imagePullSecrets', 'securityContext'].filter(f => spec[f]).map(f => [f, spec[f]])),
        containers: [{ name: 'read', image: container.image, command: ['sh', '-c',
          'cat "$0/PG_VERSION"; pg_controldata "$0" | grep -i "checksum version"', pgdata],
          resources: { requests: { cpu: '50m', memory: '64Mi' }, limits: { cpu: '200m', memory: '128Mi' } },
          volumeMounts: [{ name: 'data', mountPath: mount.mountPath, readOnly: true }] }],
        volumes: [{ name: 'data', persistentVolumeClaim: { claimName: claim, readOnly: true } }] } };
    k(['create', '-f', '-', '-o', 'name'], pod);
    try {
      let phase;
      while (Date.now() < until && !['Succeeded', 'Failed'].includes(phase)) {
        sleep(2000);
        phase = k.json(['get', 'pod', READER, '-n', namespace]).status?.phase;
      }
      if (phase !== 'Succeeded') return { major: null, dataChecksums: 'UNRECORDED', reason: 'reader ' + (phase || 'deadline') };
      const out = k(['logs', READER, '-n', namespace]).trim().split('\n');
      const version = Number(out[0]), sums = /checksum version:\s*(\d+)/i.exec(out[1] || '');
      return { major: Number.isInteger(version) ? version : null, dataChecksums: sums ? (sums[1] === '0' ? 'OFF' : 'ON') : 'UNRECORDED' };
    } finally {
      k(['delete', 'pod', READER, '-n', namespace, '--ignore-not-found', '--wait=true']);
    }
  } catch (error) {
    return { major: null, dataChecksums: 'UNRECORDED', reason: String(error.message).split('\n')[0].slice(0, 200) };
  }
}

function backup ([inputsFile, target, snapshotClass]) {
  if (!inputsFile || !target || !snapshotClass) refuse('USAGE', 'backup <binding-inputs.json> <new-absolute-backup-directory> <snapshot-class>');
  if (!path.isAbsolute(target) || fs.existsSync(target) || !fs.existsSync(path.dirname(target))) refuse('BACKUP_TARGET_REFUSED', 'an absolute path that does not exist yet, in an existing directory');
  const started = Date.now(), k = kube(), inputs = readInputs(inputsFile), ns = inputs.namespace;
  owned(k, inputs);
  const running = stopped(k, ns);
  if (running.length) refuse('BACKUP_REQUIRES_STOPPED_DEPLOYMENT', running.join(', '));
  // The deployment's own identity annotations (nightscout.libsonnet decorate): a backup of another revision than the inputs refuses.
  const sts = k.json(['get', 'statefulset', 'postgres', '-n', ns]), labels = sts.metadata.annotations || {};
  if (labels['nightscout.org/source-commit'] !== inputs.sourceCommit || labels['nightscout.org/image-deploy-commit'] !== inputs.deployCommit)
    refuse('BACKUP_SOURCE_MISMATCH', 'the namespace was rendered from other commits than the inputs');
  const workloads = {};
  for (const kind of ['deployments', 'statefulsets', 'cronjobs']) {
    for (const o of k.json(['get', kind, '-n', ns]).items) {
      const spec = kind === 'cronjobs' ? o.spec.jobTemplate.spec.template.spec : o.spec.template.spec;
      for (const c of [...(spec.initContainers || []), ...spec.containers]) workloads[kind.slice(0, -1) + '/' + o.metadata.name + '/' + c.name] = c.image;
    }
  }
  const claims = {};
  for (const part of PARTS) {
    const pvc = k.maybe(['get', 'pvc', inputs.claims[part], '-n', ns]);
    if (!pvc || pvc.status?.phase !== 'Bound') refuse('BACKUP_CLAIM_NOT_BOUND', part);
    const pv = k.json(['get', 'pv', pvc.spec.volumeName]);
    claims[part] = { name: pvc.metadata.name, capacity: pvc.status.capacity.storage, storageClass: pvc.spec.storageClassName, driver: pv.spec.csi?.driver };
  }
  const drivers = new Set(Object.values(claims).map(c => c.driver)), classes = new Set(Object.values(claims).map(c => c.storageClass));
  if (drivers.size !== 1 || !drivers.values().next().value || classes.size !== 1) refuse('BACKUP_STORAGE', 'the three claims need one CSI driver and one StorageClass');
  const secrets = k.json(['get', 'secrets', '-n', ns]).items.filter(s => deploymentSecret(s.metadata.name));
  const names = secrets.map(s => s.metadata.name);
  if (!SECRET_NAMES.every(n => names.includes(n)) || !SECRET_PREFIXES.every(p => names.some(n => n.startsWith(p)))) refuse('BACKUP_SECRETS_INCOMPLETE');

  const stamp = new Date(started).toISOString().replace(/[-:]/g, '').replace(/\..*/, '').toLowerCase();
  const backupId = 'cb-' + stamp + '-' + crypto.randomBytes(3).toString('hex');
  const snapshotNames = Object.fromEntries(PARTS.map(p => [p, backupId + '-' + kebab(p)]));
  const sourceClaims = Object.fromEntries(PARTS.map(p => [p, claims[p].name]));
  const objectLabels = { [RUN_LABEL]: inputs.runId, [BACKUP_LABEL]: backupId };
  const snapshots = render('std.objectValues(f.snapshots(' + [ns, snapshotClass, sourceClaims, snapshotNames, objectLabels].map(v => JSON.stringify(v)).join(',') + '))');
  const snapshotStarted = Date.now(), deadline = snapshotStarted + Number(process.env.NS_BACKUP_TIMEOUT_SECONDS || 1800) * 1000;
  for (const s of snapshots) k(['create', '-f', '-', '-o', 'name'], s);
  const ready = {};
  while (Object.keys(ready).length < PARTS.length) {
    if (Date.now() > deadline) refuse('BACKUP_SNAPSHOT_DEADLINE', PARTS.filter(p => !ready[p]).join(','));
    for (const part of PARTS.filter(p => !ready[p])) {
      const status = k.json(['get', 'volumesnapshot', snapshotNames[part], '-n', ns]).status || {};
      if (status.error) refuse('BACKUP_SNAPSHOT_ERROR', part + ': ' + (status.error.message || 'error'));
      if (status.readyToUse === true) ready[part] = { status, seconds: seconds(snapshotStarted) };
    }
    if (Object.keys(ready).length < PARTS.length) sleep(2000);
  }
  const parts = {};
  for (const part of PARTS) {
    const content = ready[part].status.boundVolumeSnapshotContentName;
    // Retain before the namespace can be deleted: deleting the VolumeSnapshot then keeps the provider snapshot.
    k(['patch', 'volumesnapshotcontent', content, '--type=merge', '-p', JSON.stringify({ spec: { deletionPolicy: 'Retain' }, metadata: { labels: { [BACKUP_LABEL]: backupId } } })]);
    const c = k.json(['get', 'volumesnapshotcontent', content]);
    if (c.spec.deletionPolicy !== 'Retain' || !c.status?.snapshotHandle) refuse('BACKUP_RETAIN', part);
    parts[part] = { sourceClaim: claims[part].name, claimCapacity: claims[part].capacity, snapshot: snapshotNames[part], content,
      handle: c.status.snapshotHandle, restoreSize: ready[part].status.restoreSize ?? null, readySeconds: ready[part].seconds };
  }
  const snapshotSeconds = seconds(snapshotStarted);
  const postgres = postgresFacts(k, ns, inputs.runId, claims.postgres.name, Date.now() + 300000);

  fs.mkdirSync(target, { mode: 0o700 });
  fs.mkdirSync(path.join(target, 'secrets'), { mode: 0o700 });
  const files = {};
  for (const s of secrets.sort((a, b) => a.metadata.name.localeCompare(b.metadata.name))) {
    const name = 'secrets/' + s.metadata.name + '.json', body = JSON.stringify({ name: s.metadata.name, type: s.type, data: s.data || {} }) + '\n';
    fs.writeFileSync(path.join(target, name), body, { mode: 0o600, flag: 'wx' });
    files[name] = sha256(body);
  }
  const manifest = { version: VERSION, kind: KIND, backupId, createdAt: new Date(started).toISOString(),
    namespace: ns, runId: inputs.runId, sourceCommit: inputs.sourceCommit, deployCommit: inputs.deployCommit,
    bindingIdentity: labels['nightscout.org/binding-identity'] || inputs.bindingIdentity,
    images: { app: inputs.images.app, postgres: inputs.images.postgres, workloads },
    postgres, snapshots: { driver: [...drivers][0], snapshotClass, storageClass: [...classes][0], parts },
    secrets: names.sort(), files, timings: { snapshotSeconds, totalSeconds: seconds(started) } };
  manifest.digest = manifestDigest(manifest);
  fs.writeFileSync(path.join(target, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  process.stdout.write(JSON.stringify({ step: 'backup', state: 'written', backupId, sourceCommit: manifest.sourceCommit, deployCommit: manifest.deployCommit,
    parts: PARTS.length, secrets: names.length, postgres, snapshotSeconds, totalSeconds: manifest.timings.totalSeconds }) + '\n');
}

function verify (source) {
  const manifestFile = path.join(source, 'manifest.json');
  if (!fs.existsSync(manifestFile)) refuse('RESTORE_MANIFEST_MISSING');
  if (fs.statSync(source).mode & 0o077) refuse('RESTORE_BACKUP_NOT_PRIVATE', 'the backup directory must be 0700');
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); } catch { refuse('RESTORE_MANIFEST_REFUSED'); }
  if (manifest?.version !== VERSION || manifest.kind !== KIND) refuse('RESTORE_MANIFEST_REFUSED');
  if (manifest.digest !== manifestDigest(manifest)) refuse('RESTORE_MANIFEST_DIGEST_MISMATCH');
  if (!PARTS.every(p => manifest.snapshots?.parts?.[p]?.handle) || Object.keys(manifest.snapshots.parts).length !== PARTS.length) refuse('RESTORE_MANIFEST_REFUSED');
  for (const [name, expected] of Object.entries(manifest.files)) {
    let actual; try { actual = sha256(fs.readFileSync(path.join(source, name), 'utf8')); } catch { refuse('RESTORE_FILE_MISSING', name); }
    if (actual !== expected) refuse('RESTORE_FILE_DIGEST_MISMATCH', name);
  }
  const listed = Object.keys(manifest.files).map(f => path.basename(f, '.json')).sort();
  if (canonical(listed) !== canonical([...manifest.secrets].sort()) || !listed.every(deploymentSecret)) refuse('RESTORE_MANIFEST_REFUSED', 'secrets');
  return manifest;
}

function restore ([source, inputsFile]) {
  if (!source || !inputsFile) refuse('USAGE', 'restore <backup-directory> <binding-inputs.json>');
  const started = Date.now(), manifest = verify(source), inputs = readInputs(inputsFile), ns = inputs.namespace;
  // Same source and deployment revision only: this is a restore, not an upgrade.
  if (inputs.sourceCommit !== manifest.sourceCommit || inputs.deployCommit !== manifest.deployCommit ||
      inputs.images.app !== manifest.images.app || inputs.images.postgres !== manifest.images.postgres) refuse('RESTORE_SOURCE_MISMATCH');
  const k = kube();
  owned(k, inputs);
  const present = [];
  for (const kind of ['pods', 'persistentvolumeclaims', 'deployments', 'statefulsets', 'jobs', 'cronjobs', 'volumesnapshots.snapshot.storage.k8s.io']) {
    for (const o of k.json(['get', kind, '-n', ns]).items) present.push(kind.split('.')[0] + '/' + o.metadata.name);
  }
  for (const s of k.json(['get', 'secrets', '-n', ns]).items) if (deploymentSecret(s.metadata.name)) present.push('secret/' + s.metadata.name);
  if (present.length) refuse('RESTORE_NAMESPACE_NOT_EMPTY', present.join(', '));
  const parts = manifest.snapshots.parts;
  const snapshotNames = Object.fromEntries(PARTS.map(p => [p, parts[p].snapshot]));
  for (const p of PARTS) if (k.maybe(['get', 'volumesnapshotcontent', ns + '-' + snapshotNames[p]])) refuse('RESTORE_CONTENT_EXISTS', ns + '-' + snapshotNames[p]);
  const labels = { [RUN_LABEL]: inputs.runId, [BACKUP_LABEL]: manifest.backupId };
  for (const file of Object.keys(manifest.files).sort()) {
    const row = JSON.parse(fs.readFileSync(path.join(source, file), 'utf8'));
    k(['create', '-f', '-', '-o', 'name'], { apiVersion: 'v1', kind: 'Secret', type: row.type,
      metadata: { name: row.name, namespace: ns, labels: { [RUN_LABEL]: inputs.runId } }, data: row.data });
  }
  const handles = Object.fromEntries(PARTS.map(p => [p, parts[p].handle]));
  const sizes = Object.fromEntries(PARTS.map(p => [p, parts[p].claimCapacity]));
  const a = v => JSON.stringify(v);
  const objects = render('std.flattenArrays(std.objectValues(f.imported(' + [ns, manifest.snapshots.driver, manifest.snapshots.snapshotClass, handles, snapshotNames, labels].map(a).join(',') + '))) + ' +
    'std.objectValues(f.claims(' + [ns, 'VolumeSnapshot', snapshotNames, inputs.claims, sizes, manifest.snapshots.storageClass, labels].map(a).join(',') + '))');
  for (const o of objects) k(['create', '-f', '-', '-o', 'name'], o);
  const deadline = Date.now() + Number(process.env.NS_RESTORE_TIMEOUT_SECONDS || 1800) * 1000;
  const bound = {};
  while (Object.keys(bound).length < PARTS.length) {
    if (Date.now() > deadline) refuse('RESTORE_CLAIM_DEADLINE', PARTS.filter(p => !bound[p]).join(','));
    for (const p of PARTS.filter(p => !bound[p])) if (k.json(['get', 'pvc', inputs.claims[p], '-n', ns]).status?.phase === 'Bound') bound[p] = seconds(started);
    if (Object.keys(bound).length < PARTS.length) sleep(2000);
  }
  process.stdout.write(JSON.stringify({ step: 'restore-deployment', state: 'secrets-and-claims-restored', started: false, backupId: manifest.backupId,
    namespace: ns, secrets: manifest.secrets.length, claims: inputs.claims, boundSeconds: bound, postgres: manifest.postgres,
    totalSeconds: seconds(started) }) + '\n');
}

if (require.main === module) {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'backup') backup(args);
  else if (command === 'restore') restore(args);
  else refuse('USAGE', 'cold-backup.js backup|restore ...');
}
module.exports = { canonical, manifestDigest, verify, deploymentSecret };
