#!/usr/bin/env node
'use strict';

// Invariants of the rendered Kubernetes binding. Offline: renders with `tk eval`, reads no
// cluster.
//
//   node check/invariants.js [--root <tanka root>] [--env environments/preview] [--compose <bindings/compose dir>]
//
// Prints one line per check, `ok   <check>` or `FAIL <check>: <reason>`, and exits 1 on any failure.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs'), path = require('node:path');

function args (argv) {
  const out = { root: path.resolve(__dirname, '..'), env: 'environments/synthetic', compose: null };
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i].replace(/^--/, '');
    if (!['root', 'env', 'compose'].includes(key) || argv[i + 1] === undefined) throw new Error('usage: invariants.js [--root dir] [--env path] [--compose dir]');
    out[key] = argv[i + 1];
  }
  out.root = path.resolve(out.root);
  out.compose = path.resolve(out.compose || path.join(out.root, '..', 'compose'));
  return out;
}

function tk (root, env, extra = []) {
  const inputs=['NS_SOURCE_COMMIT','NS_APP_IMAGE','NS_DEMO_IMAGE','NS_PGSTREAM_POSTGRES_IMAGE'];
  if (env.includes('preview')) for(const key of inputs)if(!process.env[key])throw new Error(key+' must name the explicit supplied artifact input');
  try { return JSON.parse(execFileSync('tk', ['eval', env, ...inputs.filter(key=>process.env[key]).flatMap(key=>['--ext-str',key+'='+process.env[key]]), ...extra], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 })); }
  catch (error) {
    if (error.stderr) throw new Error(String(error.stderr).trim());
    throw error;
  }
}

function manifests (value, out = []) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (typeof value.apiVersion === 'string' && typeof value.kind === 'string') out.push(value);
    else for (const child of Object.values(value)) manifests(child, out);
  }
  return out;
}

const WORKLOADS = ['Deployment', 'StatefulSet', 'DaemonSet', 'Job', 'CronJob', 'Pod'];
function podSpec (m) {
  if (m.kind === 'Pod') return m.spec;
  if (m.kind === 'CronJob') return m.spec.jobTemplate.spec.template.spec;
  return m.spec.template.spec;
}
function podLabels (m) {
  if (m.kind === 'Pod') return m.metadata.labels || {};
  if (m.kind === 'CronJob') return m.spec.jobTemplate.spec.template.metadata.labels || {};
  const labels=(m.spec.template.metadata || {}).labels || {};
  return m.kind==='StatefulSet'&&m.spec.replicas===1?{...labels,'statefulset.kubernetes.io/pod-name':m.metadata.name+'-0'}:labels;
}
const containersOf = spec => [...(spec.initContainers || []), ...(spec.containers || [])];
const id = m => m.kind + '/' + m.metadata.name;
// A sliced role's StatefulSet is named for its K (K-CHANGE-A1): evaluator-k<K>, realtime-k<K>.
const setOf = (w, role) => w.kind === 'StatefulSet' && w.metadata.name === role + '-k' + w.spec.replicas;
const selects = (selector, labels) => !!selector && Object.keys(selector).length > 0 && Object.entries(selector).every(([k, v]) => labels[k] === v);

function checks (all, inventory, composeDir, envMain) {
  const workloads = all.filter(m => WORKLOADS.includes(m.kind));
  const services = all.filter(m => m.kind === 'Service');
  const results = [];
  const run = (name, fn) => {
    const failures = [];
    try { fn(msg => failures.push(msg)); } catch (error) { failures.push('check raised: ' + error.message); }
    results.push({ name, failures });
  };
  // Container ports of the Pods a Service selects, by name and number.
  const targets = svc => {
    const out = [];
    for (const w of workloads) {
      if (!selects(svc.spec.selector, podLabels(w))) continue;
      for (const c of containersOf(podSpec(w))) for (const p of c.ports || []) out.push({ workload: w, container: c.name, port: p });
    }
    return out;
  };
  const resolve = (svc, sp) => targets(svc).filter(t => t.port.name === sp.targetPort || t.port.containerPort === (sp.targetPort ?? sp.port));

  run('edge-configuration', fail => {
    const source=fs.readFileSync(path.join(__dirname,'../assets/nginx.conf'),'utf8');
    const maps=all.filter(m=>m.kind==='ConfigMap'&&m.metadata.name==='edge-nginx');
    let projected=source;
    if(Object.hasOwn(inventory,'edgeConfiguration')) {
      const c=inventory.edgeConfiguration,r=c?.requested,fields=['workerProcesses','workerConnections'];
      if(!r || typeof r!=='object' || Array.isArray(r) || !Object.keys(r).length || Object.keys(r).some(k=>!fields.includes(k)) ||
          Object.entries(r).some(([k,v])=>!Number.isSafeInteger(v)||v<1||(k==='workerProcesses'&&v>1024))) { fail('EDGE_CONFIGURATION'); return; }
      const expected={requested:r,effective:{workerProcesses:r.workerProcesses??'auto',workerConnections:r.workerConnections??1024},sourceAsset:'assets/nginx.conf',descriptorLimit:'INHERITED_OS_UNMEASURED'};
      if(!require('node:util').isDeepStrictEqual(c,expected))fail('EDGE_INVENTORY_CHANGED');
      if(['worker_processes','worker_connections','worker_processes auto;','worker_connections 1024;'].some(s=>source.split(s).length!==2)) { fail('EDGE_SOURCE_SHAPE'); return; }
      if(Object.hasOwn(r,'workerProcesses'))projected=projected.replace('worker_processes auto;','worker_processes '+r.workerProcesses+';');
      if(Object.hasOwn(r,'workerConnections'))projected=projected.replace('worker_connections 1024;','worker_connections '+r.workerConnections+';');
    }
    // The edge's trusted peers (nginx.conf `geo $edge_trusted_peer`): IP addresses or CIDRs only; absent trusts none.
    const geo='geo $edge_trusted_peer { default 0; }';
    if(source.split(geo).length!==2) { fail('EDGE_SOURCE_SHAPE'); return; }
    if(Object.hasOwn(inventory,'edgeTrustedPeers')) {
      const peers=inventory.edgeTrustedPeers,net=require('node:net');
      if(!Array.isArray(peers) || !peers.length || peers.some(p=>{ if(typeof p!=='string')return true; const [a,b,x]=p.split('/'),f=net.isIP(a); return !f||x!==undefined||(b!==undefined&&(!/^(?:0|[1-9][0-9]{0,2})$/.test(b)||Number(b)>(f===4?32:128))); })) { fail('EDGE_TRUSTED_PEERS'); return; }
      projected=projected.replace(geo,'geo $edge_trusted_peer { default 0;'+peers.map(p=>' '+p+' 1;').join('')+' }');
    }
    if (inventory.slices?.realtime > 1) projected = projected.replace('upstream realtime { server realtime:1339; }', 'upstream realtime { server socket-edge:1343; }');
    if(maps.length!==1 || !require('node:util').isDeepStrictEqual(maps[0].data,{'nginx.conf':projected}) || maps[0].binaryData)fail('EDGE_CONFIGMAP_CHANGED');
  });

  // The roles' one peer list (decision deployment-ingress-peer-list-trust): core refuses to start a multitenant role
  // without TRUST_PROXY, so every serving container carries the inventory's value, and no retired setting is set.
  run('trust-proxy', fail => {
    const peers = inventory.trustProxy, net = require('node:net');
    if (!Array.isArray(peers) || !peers.length || peers.some(p => { if (typeof p !== 'string') return true; const [a, b, x] = p.split('/'), f = net.isIP(a); return !f || x !== undefined || (b !== undefined && (!/^(?:0|[1-9][0-9]{0,2})$/.test(b) || Number(b) > (f === 4 ? 32 : 128))); })) { fail('TRUST_PROXY_PEERS'); return; }
    const want = peers.join(','), seen = new Set();
    for (const w of workloads) for (const c of containersOf(podSpec(w))) {
      const env = c.env || [], value = env.find(e => e.name === 'TRUST_PROXY');
      if (env.some(e => e.name === 'NS_TENANT_RESOLUTION' || e.name === 'NS_TRUSTED_PEERS')) fail(id(w) + '/' + c.name + ' sets a retired tenant-resolution setting');
      if (['api', 'realtime', 'tenant-admin', 'ui'].includes(c.name)) { seen.add(c.name); if (value?.value !== want) fail(id(w) + '/' + c.name + ' TRUST_PROXY is ' + JSON.stringify(value?.value) + ', not the inventory peer list'); }
    }
    for (const role of ['api', 'realtime', 'tenant-admin', 'ui']) if (!seen.has(role)) fail('no ' + role + ' container carries TRUST_PROXY');
  });

  run('admin-not-public', fail => {
    if (all.some(m => m.kind === 'Ingress')) fail('an Ingress is rendered; the consumer entry is the edge Service only');
    for (const svc of services) {
      const type = svc.spec.type || 'ClusterIP';
      const consumer = (svc.metadata.annotations || {})['nightscout.org/consumer-entry'] === 'true';
      for (const sp of svc.spec.ports || []) {
        for (const t of resolve(svc, sp)) {
          if (t.port.name !== 'int-admin' && t.port.containerPort !== 1342) continue;
          if (type !== 'ClusterIP') fail('Service/' + svc.metadata.name + ' exposes the admin port as ' + type);
          if (consumer) fail('Service/' + svc.metadata.name + ' is the consumer entry and exposes the admin port');
          if (svc.metadata.name !== 'admin') fail('Service/' + svc.metadata.name + ' exposes the admin port; only Service/admin may');
        }
      }
      if (type !== 'ClusterIP' && !consumer) fail('Service/' + svc.metadata.name + ' is ' + type + ' but is not the consumer entry');
    }
    const nginx = all.find(m => m.kind === 'ConfigMap' && m.metadata.name === 'edge-nginx');
    if (!nginx) fail('edge nginx ConfigMap missing');
    else if (/\badmin\b\s*:|:1342\b|tenant-admin|:1341\b/.test(nginx.data['nginx.conf'].replace(/location[^{]*\{\s*return 404;\s*\}/g, ''))) fail('the edge nginx.conf routes to the admin or owner plane');
    const adminPods = workloads.filter(w => containersOf(podSpec(w)).some(c => (c.ports || []).some(p => p.name === 'int-admin')));
    for (const w of adminPods) {
      const pols = all.filter(m => m.kind === 'NetworkPolicy' && Object.keys(m.spec.podSelector.matchLabels || {}).length && selects(m.spec.podSelector.matchLabels, podLabels(w)));
      if (!pols.length) fail(id(w) + ' has no NetworkPolicy of its own; the namespace default would be its only boundary');
      for (const p of pols) for (const rule of p.spec.ingress || []) {
        const from = rule.from || [];
        if (!from.length || from.some(f => f.ipBlock || f.namespaceSelector || (f.podSelector || {}).matchLabels?.['app.kubernetes.io/component'] !== 'operator')) fail('NetworkPolicy/' + p.metadata.name + ' admits more than operator Pods to the admin plane');
      }
    }
  });

  run('secrets-by-reference', fail => {
    const SECRET_NAME = /^(?!.*_(TTL|FILE|PATH|ENV|DIR)$).*(PASSWORD|TOKEN|SECRET|CREDENTIAL|PRIVATE)|_PG$|^NS_VAULT_[0-9]+$/;
    const SECRET_VALUE = [/[a-z]+:\/\/[^\s/:@]+:[^\s@]+@/i, /\bhvs\.[A-Za-z0-9_-]{20,}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/];
    // The one exception is the empty ns-vault-unseal (no data of any kind): its key is patched in by the provision step (check vault-unseal).
    for (const m of all) if (m.kind === 'Secret' && !(m.metadata.name === 'ns-vault-unseal' && !['data', 'stringData', 'binaryData'].some(f => f in m))) fail('Secret/' + m.metadata.name + ' is rendered; Secrets are created at apply time, never committed');
    for (const m of all.filter(m => m.kind === 'ConfigMap')) {
      for (const [k, v] of Object.entries(m.data || {})) if (SECRET_VALUE.some(re => re.test(v))) fail('ConfigMap/' + m.metadata.name + ' key ' + k + ' holds credential material');
    }
    for (const w of workloads) {
      const spec = podSpec(w);
      for (const c of containersOf(spec)) {
        for (const e of c.env || []) {
          if (e.value !== undefined && (SECRET_NAME.test(e.name) || SECRET_VALUE.some(re => re.test(e.value)))) fail(id(w) + ' container ' + c.name + ' env ' + e.name + ' is a literal; it must come from a Secret reference');
          if (e.valueFrom && e.valueFrom.configMapKeyRef && SECRET_NAME.test(e.name)) fail(id(w) + ' container ' + c.name + ' env ' + e.name + ' comes from a ConfigMap');
        }
        for (const f of c.envFrom || []) if (!f.secretRef) fail(id(w) + ' container ' + c.name + ' envFrom must be a secretRef');
        for (const vm of c.volumeMounts || []) {
          const vol = (spec.volumes || []).find(v => v.name === vm.name);
          if (/^\/run\/(ns-secret|secrets)(\/|$)/.test(vm.mountPath) && !(vol && vol.secret)) fail(id(w) + ' container ' + c.name + ' mounts ' + vm.mountPath + ' from a non-Secret volume ' + vm.name);
        }
      }
      for (const v of spec.volumes || []) if (/^secret-/.test(v.name) && !v.secret) fail(id(w) + ' volume ' + v.name + ' is named as private documents but is not a Secret');
    }
  });

  run('images-pinned', fail => {
    const DIGEST = /@sha256:[0-9a-f]{64}$/;
    const EXACT = /:(v?[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?|[0-9a-f]{40})$/;
    for (const w of workloads) for (const c of containersOf(podSpec(w))) {
      if (typeof c.image !== 'string' || !(DIGEST.test(c.image) || EXACT.test(c.image))) fail(id(w) + ' container ' + c.name + ' image ' + c.image + ' is not pinned by digest or exact tag');
    }
  });

  // Decision deployment-signing-secret: the deployment signing secret is one Secret, mounted as
  // a file into exactly the roles that issue tokens; Vault holds no copy and the Agent renders
  // only its token.
  run('signing-secret-one-object', fail => {
    const ISSUERS = ['admin', 'api', 'tenant-admin'], mounted = [];
    for (const w of workloads) {
      const spec = podSpec(w), volumes = (spec.volumes || []).filter(v => v.secret?.secretName === 'ns-signing-secret');
      for (const c of [...(spec.initContainers || []), ...(spec.containers || [])]) {
        const mounts = (c.volumeMounts || []).filter(m => volumes.some(v => v.name === m.name));
        const env = (c.env || []).find(e => e.name === 'NS_SIGNING_SECRET_FILE');
        if (!mounts.length) { if (env) fail(id(w) + ' container ' + c.name + ' names the signing secret file without mounting it'); continue; }
        mounted.push(c.name);
        if (mounts.some(m => m.mountPath !== '/run/ns-signing' || !m.readOnly)) fail(id(w) + ' container ' + c.name + ' must mount the signing Secret read-only at /run/ns-signing');
        if (env?.value !== '/run/ns-signing/signing-secret') fail(id(w) + ' container ' + c.name + ' must read NS_SIGNING_SECRET_FILE from the mounted Secret');
      }
    }
    if (JSON.stringify([...mounted].sort()) !== JSON.stringify(ISSUERS)) fail('the signing Secret must be mounted by exactly ' + ISSUERS.join(', ') + '; found ' + (mounted.sort().join(', ') || 'none'));
    const agent = all.find(m => m.kind === 'ConfigMap' && m.metadata.name === 'vault-agent-config');
    for (const text of Object.values(agent?.data || {})) if (/\btemplate\s*\{|_kv\//.test(text)) fail('the Vault Agent must render only its token; the signing secret is not in Vault');
  });

  // Every long-running process that calls Vault reads a token its own Vault Agent renews (lane VAULT-SIDECAR, 2026-12-16): a
  // role token that only the provision Job creates expires 24 h later and nothing renews it. Each such Pod carries the native
  // vault-agent sidecar with its own Agent file and its own service account (its Kubernetes auth role, so its own policy),
  // and the role container reads the sink at /run/ns-vault/token.
  run('vault-agent-token-source', fail => {
    const config = all.find(m => m.kind === 'ConfigMap' && m.metadata.name === 'vault-agent-config');
    const accounts = new Map();
    for (const w of workloads.filter(w => !['Job', 'CronJob'].includes(w.kind))) {
      const spec = podSpec(w);
      for (const c of spec.containers || []) {
        if (!(c.env || []).some(e => e.name === 'NS_VAULT_ADDR')) continue;
        if ((c.env || []).find(e => e.name === 'NS_VAULT_TOKEN_FILE')?.value !== '/run/ns-vault/token') fail(id(w) + ' container ' + c.name + ' calls Vault without reading the Agent sink (NS_VAULT_TOKEN_FILE)');
        const sink = (spec.volumes || []).find(v => v.name === 'ns-vault');
        if (!sink?.emptyDir || !(c.volumeMounts || []).some(m => m.name === 'ns-vault' && m.mountPath === '/run/ns-vault' && m.readOnly === true)) fail(id(w) + ' container ' + c.name + ' must mount the Agent sink read-only at /run/ns-vault');
        const agent = (spec.initContainers || []).find(x => x.name === 'vault-agent');
        const file = /^-config=\/vault\/config\/([a-z-]+\.hcl)$/.exec(agent?.args?.at(-1) || '')?.[1];
        if (!agent || agent.restartPolicy !== 'Always' || !file || !config?.data?.[file]) { fail(id(w) + ' needs the native vault-agent sidecar with its own file in vault-agent-config'); continue; }
        if (!spec.serviceAccountName) { fail(id(w) + ' needs its own service account for its Kubernetes auth role'); continue; }
        const role = /role = "([a-z_]+)"/.exec(config.data[file])?.[1], prior = accounts.get(spec.serviceAccountName);
        if (prior && prior !== role) fail('service account ' + spec.serviceAccountName + ' logs in as two Vault roles (' + prior + ', ' + role + ')');
        accounts.set(spec.serviceAccountName, role);
      }
    }
    for (const [account, role] of accounts) for (const [other, again] of accounts) if (account !== other && role === again) fail('Vault role ' + role + ' is shared by ' + account + ' and ' + other);
  });

  run('writer-driven-input', fail => {
    const streams=workloads.filter(w=>(podSpec(w).containers||[]).some(c=>c.name==='pgstream'));
    if (inventory.inputTransport !== 'writer-driven') fail('writer-driven is the only input transport');
    if (streams.length || inventory.documents.pgstream) fail('writer-driven input must omit pgstream');
    const evaluator = services.find(v => v.metadata.name === 'evaluator');
    if (evaluator?.spec.clusterIP !== 'None' || !evaluator.spec.ports.some(p => p.port === 19002 && p.targetPort === 'int-role')) fail('writer hints require the private ordinal evaluator Service');
    const postgres = workloads.find(w => w.metadata.name === 'postgres');
    if (podSpec(postgres).containers.find(c => c.name === 'postgres').args.some(x => /wal_level=logical|wal2json/.test(x))) fail('writer-driven input must omit logical decoding');
    for (const role of ['api', 'evaluator', 'realtime', 'tenant-admin']) {
      const workload = workloads.find(w => w.metadata.name === role || setOf(w, role));
      const env = Object.fromEntries(podSpec(workload).containers.find(c => c.name === role).env.map(x => [x.name, x.value]));
      if (env.NS_INPUT_TRANSPORT !== 'writer-driven' || env.NS_EVALUATOR_SLICES !== String(inventory.slices.evaluator) || env.NS_REALTIME_SLICES !== String(inventory.slices.realtime)) fail(role + ' writer target counts differ from the bound slices');
    }
  });

  run('evaluator-statefulset', fail => {
    // Decision statefulset-ordinal-scaling: a StatefulSet of slices.evaluator Pods governed by the
    // headless `evaluator` Service. Each Pod reads its ordinal from its hostname (evaluator-<i>)
    // and K from NS_EVALUATOR_SLICES; evaluator i is evaluator-<i>.evaluator.
    const hosts = workloads.filter(w => (podSpec(w).containers || []).some(c => c.name === 'evaluator'));
    if (hosts.length !== 1) return fail('the evaluator must run in exactly one workload, found ' + hosts.length);
    const w = hosts[0], k = inventory.slices.evaluator;
    if (w.kind !== 'StatefulSet' || w.spec.replicas !== k) fail(id(w) + ' must be a StatefulSet of slices.evaluator replicas');
    if (!setOf(w, 'evaluator') || w.spec.serviceName !== 'evaluator') fail('the evaluator StatefulSet must be named evaluator-k<K> and governed by the evaluator Service (Pod DNS evaluator-k<K>-<i>.evaluator)');
    const container = podSpec(w).containers.find(c => c.name === 'evaluator'), env = container.env || [];
    if (env.find(e => e.name === 'NS_EVALUATOR_SLICES')?.value !== String(k)) fail('NS_EVALUATOR_SLICES must equal slices.evaluator');
    if (env.some(e => ['NS_PGSTREAM_EVALUATOR_SLICE', 'NS_PGSTREAM_RECEIVER_URL', 'NS_SLICE_ORDINAL'].includes(e.name))) fail('the evaluator derives its slice and receiver from its hostname and K');
    // Core's command runs directly under node, with one node flag: the V8 heap ceiling (memory-limits checks its value against the limit).
    if (container.command?.[0] !== 'node' || !/^--max-old-space-size=\d+$/.test(container.command?.[1] || '') || container.command.slice(2).join(' ') !== 'bin/nightscout.js multitenant evaluator') fail('the evaluator runs core\'s command directly with one V8 heap ceiling flag');
    if (env.some(e => e.name === 'NODE_OPTIONS')) fail('the evaluator takes no NODE_OPTIONS');
  });

  run('realtime-slices', fail => {
    // Realtime slice = pod index, K = NS_SLICE_COUNT, both from the one `slices.realtime` value.
    const w = workloads.find(x => setOf(x, 'realtime'));
    if (!w) return fail('realtime must be a StatefulSet');
    const env = Object.fromEntries((podSpec(w).containers.find(c => c.name === 'realtime').env || []).map(e => [e.name, e]));
    if (env.NS_SLICE_COUNT?.value !== String(w.spec.replicas) || w.spec.replicas !== inventory.slices.realtime) fail('NS_SLICE_COUNT and replicas must both be slices.realtime');
    if (env.NS_SLICE_ORDINAL?.valueFrom?.fieldRef?.fieldPath !== "metadata.labels['apps.kubernetes.io/pod-index']") fail('NS_SLICE_ORDINAL must come from the pod-index label');
    // The realtime heap ceiling: one node flag derived from its memory limit (memory-limits checks its value); never NODE_OPTIONS.
    const container = podSpec(w).containers.find(c => c.name === 'realtime');
    if (container.command?.[0] !== 'node' || !/^--max-old-space-size=\d+$/.test(container.command?.[1] || '') || container.command.slice(2).join(' ') !== 'bin/nightscout.js multitenant realtime') fail('realtime runs core\'s command directly with one V8 heap ceiling flag');
    if ((container.env || []).some(e => e.name === 'NODE_OPTIONS')) fail('realtime takes no NODE_OPTIONS');
  });

  run('role-probes', fail => {
    // Core health endpoints on the role's private listener; startup allows 900 s for the listener.
    // Startup uses /healthz/live, so a boot that waits for PostgreSQL (up, not ready) is never killed
    // into crash-loop back-off (core ruling 2026-12-02 (2)); readiness uses /healthz/ready.
    for (const role of ['api', 'realtime', 'evaluator', 'tenant-admin']) {
      const startupPath = '/healthz/live';
      const hosts = workloads.flatMap(w => (podSpec(w).containers || []).filter(c => c.name === role).map(c => [w, c]));
      if (!hosts.length) fail('no container named ' + role);
      for (const [w, c] of hosts) {
        if (c.readinessProbe?.httpGet?.path !== '/healthz/ready' || c.startupProbe?.httpGet?.path !== startupPath || c.livenessProbe?.httpGet?.path !== '/healthz/live') fail(id(w) + ' container ' + role + ' must probe ' + startupPath + ' (startup), /healthz/ready (readiness) and /healthz/live (liveness)');
        const p = c.startupProbe || {};
        if ((p.periodSeconds || 10) * (p.failureThreshold || 3) < 900) fail(id(w) + ' container ' + role + ' startupProbe must allow at least 900 s (Compose start_period)');
      }
    }
  });

  run('no-overlap-update', fail => {
    // Deployments other than api replace by Recreate. StatefulSets use the ordinary rolling update;
    // a realtime K change is one (decision statefulset-ordinal-scaling). api rolls (below).
    for (const w of workloads) if (w.kind === 'Deployment' && w.metadata.name !== 'api' && (w.spec.strategy || {}).type !== 'Recreate') fail(id(w) + ' strategy must be Recreate (a RollingUpdate overlaps old and new Pods)');
    const admin = workloads.find(w => w.kind === 'Deployment' && w.metadata.name === 'tenant-admin');
    if (!admin || admin.spec.replicas !== 1 || (admin.spec.strategy || {}).type !== 'Recreate') fail('Deployment/tenant-admin must be one Recreate replica');
  });

  run('slice-rollout-pacing', fail => {
    // D6 H12b: evaluator and realtime StatefulSets pace a rolling update by minReadySeconds.
    const sliced = w => setOf(w, 'evaluator') || setOf(w, 'realtime');
    for (const w of workloads) if (sliced(w) &&
      !(Number.isSafeInteger(w.spec.minReadySeconds) && w.spec.minReadySeconds > 0)) fail(id(w) + ' must set minReadySeconds');
    // C5(6) (maintainer, 2026-12-02): a node drain takes their slices down one at a time.
    for (const w of workloads) if (sliced(w)) {
      const pdbs = all.filter(m => m.kind === 'PodDisruptionBudget' && selects(m.spec.selector?.matchLabels, podLabels(w)));
      if (pdbs.length !== 1 || pdbs[0].spec.maxUnavailable !== 1) fail('exactly one PodDisruptionBudget with maxUnavailable 1 must select ' + id(w) + ' Pods (found ' + pdbs.length + ')');
    }
  });

  run('k-change-sets', fail => {
    // K-CHANGE-A1: a K change is one apply that creates the new set and `tk prune` removes the old, so each
    // sliced StatefulSet is named for its K and carries the slices label in its selector, Pod template and
    // PodDisruptionBudget, and the spread selects its own set; Services select by component only and span both sets; every
    // address a role derives names the set (evaluator-k<K>-<i>, realtime-k<K>-<i>).
    const label = 'nightscout.org/slices';
    for (const role of ['evaluator', 'realtime']) {
      const sets = workloads.filter(w => w.kind === 'StatefulSet' && w.metadata.name.startsWith(role + '-k'));
      if (sets.length !== 1) { fail('exactly one ' + role + ' StatefulSet must be rendered (found ' + sets.length + ')'); continue; }
      const w = sets[0], k = String(w.spec.replicas);
      if (w.metadata.name !== role + '-k' + k) fail(id(w) + ' must be named ' + role + '-k' + k);
      if (w.spec.selector.matchLabels[label] !== k || podLabels(w)[label] !== k) fail(id(w) + ' selector and Pod template must carry ' + label + '=' + k);
      const pdb = all.find(m => m.kind === 'PodDisruptionBudget' && m.metadata.name === w.metadata.name);
      if (!pdb || pdb.spec.selector?.matchLabels?.[label] !== k) fail(id(w) + ' needs a PodDisruptionBudget of the same name that selects ' + label + '=' + k);
      // The default spread selects its own set (component + slices label), so a new set does not count the old one.
      for (const t of w.spec.template.spec.topologySpreadConstraints || []) if ((t.labelSelector?.matchLabels || {})[label] !== k) fail(id(w) + ' spread must select its own set (' + label + '=' + k + '), so a new set spreads on its own');
      for (const svc of services) if (selects(svc.spec.selector, podLabels(w)) && label in svc.spec.selector) fail(id(svc) + ' must select by component only, so it spans both sets');
      const addr = (c, name) => (c.env || []).find(e => e.name === name)?.value;
      for (const host of workloads) for (const c of podSpec(host).containers || []) {
        const ev = addr(c, 'NS_EVALUATOR_SLICE_URL'), rt = addr(c, 'NS_REALTIME_SLICE_URL'), peers = addr(c, 'NS_REALTIME_SLICE_PEERS');
        if (role === 'evaluator' && ev !== undefined && !ev.startsWith('http://evaluator-k' + k + '-{i}.evaluator:')) fail(id(host) + ' ' + c.name + ' NS_EVALUATOR_SLICE_URL must name evaluator-k' + k);
        if (role === 'realtime' && rt !== undefined && !rt.startsWith('http://realtime-k' + k + '-{i}.realtime-peers:')) fail(id(host) + ' ' + c.name + ' NS_REALTIME_SLICE_URL must name realtime-k' + k);
        if (role === 'realtime' && peers !== undefined && !JSON.parse(peers).every(p => p.url.startsWith('http://realtime-k' + k + '-'))) fail(id(host) + ' ' + c.name + ' NS_REALTIME_SLICE_PEERS must name realtime-k' + k);
        const map = addr(c, 'NS_REALTIME_STATIC_ROUTE_MAP');
        if (role === 'realtime' && map !== undefined && !JSON.parse(map).upstreams.every(u => u.startsWith('http://realtime-k' + k + '-'))) fail(id(host) + ' ' + c.name + ' route map upstreams must name realtime-k' + k);
      }
    }
  });

  run('api-rolling-update', fail => {
    // C5 (api-rolling-update, amended 2026-11-30): RollingUpdate with maxUnavailable 0 and default
    // surge, two or more replicas, a preStop sleep on the api container that the grace period holds
    // together with core's shutdown bound, and a PodDisruptionBudget that selects the api Pods.
    const api = workloads.filter(w => w.kind === 'Deployment' && w.metadata.name === 'api');
    if (api.length !== 1) { fail('one Deployment/api expected'); return; }
    const w = api[0], strategy = w.spec.strategy || {};
    const rolling = strategy.rollingUpdate || {};
    if (strategy.type !== 'RollingUpdate' || rolling.maxUnavailable !== 0 || Object.keys(rolling).some(k => k !== 'maxUnavailable')) fail(id(w) + ' must use RollingUpdate with maxUnavailable 0 and the default surge');
    if (!Number.isSafeInteger(w.spec.replicas) || w.spec.replicas < 2) fail(id(w) + ' must have two or more replicas');
    if (inventory.apiReplicas !== undefined && w.spec.replicas !== inventory.apiReplicas) fail(id(w) + ' replicas must be apiReplicas');
    const container = containersOf(podSpec(w)).find(c => c.name === 'api');
    const sleep = container?.lifecycle?.preStop?.sleep?.seconds;
    if (!Number.isSafeInteger(sleep) || sleep < 1) fail(id(w) + ' container api must have a preStop sleep');
    else if (!(podSpec(w).terminationGracePeriodSeconds > sleep + 10)) fail(id(w) + ' terminationGracePeriodSeconds must exceed the preStop sleep plus the 10 s core shutdown bound');
    const pdbs = all.filter(m => m.kind === 'PodDisruptionBudget' && selects(m.spec.selector?.matchLabels, podLabels(w)));
    if (pdbs.length !== 1) fail('exactly one PodDisruptionBudget must select the api Pods (found ' + pdbs.length + ')');
    else if (pdbs[0].spec.maxUnavailable === undefined && pdbs[0].spec.minAvailable === undefined) fail(id(pdbs[0]) + ' sets no availability bound');
  });

  run('private-directories', fail => {
    // An emptyDir root is root-owned 3777 under fsGroup; core refuses it as the socket directory
    // (transport.js SOCKET_IPC_DIRECTORY_REFUSED). Role containers mount the 0700 subdirectory.
    for (const w of workloads) for (const c of (podSpec(w).containers || [])) for (const vm of c.volumeMounts || []) {
      if ((vm.name === 'ns-ipc' || /^config-/.test(vm.name)) && vm.subPath !== 'd') fail(id(w) + ' container ' + c.name + ' mounts ' + vm.name + ' at its root; mount the 0700 subdirectory (subPath d)');
    }
  });

  run('service-links-off', fail => {
    for (const w of workloads) if (podSpec(w).enableServiceLinks !== false) fail(id(w) + ' must set enableServiceLinks: false (Service links inject <SERVICE>_PORT=tcp://... and collide with API_PORT/REALTIME_PORT/ADMIN_PORT)');
  });

  run('admin-vault-trust', fail => {
    const admin = workloads.find(w => w.metadata.name === 'admin');
    const spec = podSpec(admin), container = spec.containers.find(c => c.name === 'admin');
    if (!(container.env || []).some(e => e.name === 'NODE_EXTRA_CA_CERTS' && e.value === '/run/ns-ca/ca.crt')) fail('source admin must load the exact Vault CA before Node startup');
    if (!(container.volumeMounts || []).some(v => v.name === 'ns-ca' && v.mountPath === '/run/ns-ca' && v.readOnly === true) || !(spec.volumes || []).some(v => v.name === 'ns-ca' && v.secret?.secretName === 'ns-ca')) fail('source admin requires the read-only namespace Vault CA mount');
  });

  run('admin-vault-provisioning-network', fail => {
    const policy = all.find(m => m.kind === 'NetworkPolicy' && m.metadata.name === 'vault-from-app');
    const allowed = (policy?.spec.ingress || []).some(rule => (rule.ports || []).some(p => p.port === 8200 && p.protocol === 'TCP') && (rule.from || []).some(peer => peer.podSelector?.matchLabels?.['app.kubernetes.io/component'] === 'admin'));
    if (!allowed) fail('source admin provisioning requires Vault TCP8200 ingress');
  });

  run('source-command-identity', fail => {
    for (const w of workloads) {
      // Opt-in lab metrics: exactly its two containers, at exactly the digests the inventory declares.
      const lab = inventory.labMetrics?.enabled ? { prometheus: inventory.labMetrics.images.prometheus, 'postgres-exporter': inventory.labMetrics.images.postgresExporter } : {};
      // Serving workloads run the stock application image; a one-shot Job (provision, primer, connector-entry) may run the
      // deployment tooling image built FROM it.
      const allowed = w.kind === 'Job' ? [inventory.images.app, inventory.images.tooling] : [inventory.images.app];
      for (const c of containersOf(podSpec(w))) if (Object.hasOwn(lab, c.name) ? c.image!==lab[c.name] : !['postgres','vault','vault-agent','unseal','nginx'].includes(c.name) && !allowed.includes(c.image)) fail(c.name+' image differs from declared immutable application image');
      const a=w.metadata.annotations||{};
      if (a['nightscout.org/source-commit']!==inventory.sourceCommit || a['nightscout.org/image-deploy-commit']!==inventory.imageDeployCommit || a['nightscout.org/binding-identity']!==inventory.bindingIdentity) fail(id(w)+' provenance annotations differ from inventory');
    }
    const pg=workloads.find(w=>w.metadata.name==='postgres');
    const p=podSpec(pg).containers.find(c=>c.name==='postgres');
    if(p.command)fail('postgres must retain its image entrypoint for initdb');
    const bootstrap=containersOf(podSpec(workloads.find(w=>w.metadata.name==='provision'))).find(c=>c.name==='bootstrap');
    const env=Object.fromEntries(bootstrap.env.map(e=>[e.name,e.value]));
    if(env.NS_SOURCE_COMMIT!==inventory.sourceCommit || env.NS_DEPLOY_COMMIT!==inventory.imageDeployCommit || env.NS_INPUT_TRANSPORT !== 'writer-driven')fail('bootstrap source/producer identity is missing or wrong');
  });

  run('stock-image-roles', fail => {
    // Every serving process runs the stock core image with core's own command (`nightscout multitenant <role>`, through
    // node for the heap flag); this repository's code (deploy/multitenant, the provision overlay) runs only in the tooling
    // image, and only in one-shot Jobs.
    const roles = { api: 'api', realtime: 'realtime', evaluator: 'evaluator', 'tenant-admin': 'tenant-admin', admin: 'admin', vcpool: 'vcpool', ui: 'ui', 'socket-edge': 'socket-edge' };
    for (const w of workloads) {
      for (const c of containersOf(podSpec(w))) {
        const text = JSON.stringify(c.command || []) + JSON.stringify(c.args || []);
        const deployCode = /deploy\/multitenant|\/run\/ns-overlay\//.test(text);
        if (deployCode && (w.kind !== 'Job' || c.image !== inventory.images.tooling)) fail(id(w) + ' ' + c.name + ' runs deployment code outside a tooling-image Job');
        if (c.image === inventory.images.tooling && w.kind !== 'Job') fail(id(w) + ' ' + c.name + ' runs the tooling image in a serving workload');
        if (!['Deployment', 'StatefulSet'].includes(w.kind) || c.image !== inventory.images.app) continue;
        const role = w.metadata.labels?.['app.kubernetes.io/component'];
        if (!Object.hasOwn(roles, role)) continue;
        const command = (c.command || []).filter(a => !/^--max-old-space-size=\d+$/.test(a));
        if (command.join(' ') !== 'node bin/nightscout.js multitenant ' + roles[role]) fail(id(w) + ' ' + c.name + ' must run core\'s `nightscout multitenant ' + roles[role] + '`');
      }
    }
  });

  run('memory-limits', fail => {
    // DAY2-RESILIENCE: every long-running Node role (a Deployment or StatefulSet container running node from the application
    // image) carries a memory limit of at least its request and one V8 heap ceiling of at most 0.75 x that limit, so a role over
    // its limit is restarted alone and the heap never outruns the limit or the node. Applies to requests-v1 renders.
    if ((inventory.resourceAccounting || 'limits-v1') !== 'requests-v1') return;
    const miB = q => { const m = /^([0-9]+)(Mi|Gi)$/.exec(String(q || '')); return m ? Number(m[1]) * (m[2] === 'Gi' ? 1024 : 1) : NaN; };
    let seen = 0;
    for (const w of workloads) {
      if (!['Deployment', 'StatefulSet'].includes(w.kind)) continue;
      for (const c of podSpec(w).containers || []) {
        if (c.command?.[0] !== 'node' || c.image !== inventory.images.app) continue;
        seen++;
        const flag = (c.command || []).filter(a => /^--max-old-space-size=/.test(a));
        const request = miB(c.resources?.requests?.memory), limit = miB(c.resources?.limits?.memory);
        if (!(limit >= request)) { fail(id(w) + ' container ' + c.name + ' needs a memory limit (' + (c.resources?.limits?.memory || 'none') + ') at or above its request (' + c.resources?.requests?.memory + ')'); continue; }
        const heap = flag.length === 1 && c.command[1] === flag[0] ? Number(flag[0].split('=')[1]) : NaN;
        if (!(Number.isInteger(heap) && heap > 0)) fail(id(w) + ' container ' + c.name + ' needs exactly one V8 heap ceiling flag right after node');
        else if (heap > 0.75 * limit) fail(id(w) + ' container ' + c.name + ' V8 heap ceiling ' + heap + ' MiB is above 0.75 x its memory limit ' + c.resources.limits.memory);
        if ((c.env || []).some(e => e.name === 'NODE_OPTIONS')) fail(id(w) + ' container ' + c.name + ' takes no NODE_OPTIONS');
      }
    }
    if (!seen) fail('no long-running Node role found');
  });

  run('long-running-limits', fail => {
    // DAY2-RESILIENCE: every long-running role has a memory limit at or above its request, so a role over its limit is
    // restarted alone and the node stays Ready: the Node roles (memory-limits) and the non-Node roles api-side edge (nginx),
    // vault, its unseal sidecar and postgres. Exempt: one-shot Jobs and CronJobs (provision steps, primer, connector-entry,
    // the device-status seal), which end on their own, and the opt-in lab sidecars and the Vault Agent, which are not roles.
    if ((inventory.resourceAccounting || 'limits-v1') !== 'requests-v1') return;
    const miB = q => { const m = /^([0-9]+)(Mi|Gi)$/.exec(String(q || '')); return m ? Number(m[1]) * (m[2] === 'Gi' ? 1024 : 1) : NaN; };
    const roles = ['api', 'evaluator', 'realtime', 'tenant-admin', 'admin', 'ui', 'vcpool', 'nginx', 'vault', 'unseal', 'postgres'];
    const found = new Set();
    for (const w of workloads) {
      if (!['Deployment', 'StatefulSet'].includes(w.kind)) continue;
      for (const c of containersOf(podSpec(w))) {
        if (!roles.includes(c.name)) continue;
        found.add(c.name);
        if (!(miB(c.resources?.limits?.memory) >= miB(c.resources?.requests?.memory))) fail(id(w) + ' long-running role ' + c.name + ' needs a memory limit at or above its request');
      }
    }
    for (const r of ['api', 'evaluator', 'realtime', 'tenant-admin', 'admin', 'ui', 'nginx', 'vault', 'unseal', 'postgres']) if (!found.has(r)) fail('long-running role ' + r + ' not found');
  });

  run('vault-unseal', fail => {
    // DAY2-RESILIENCE: Vault unseals itself from the one Secret ns-vault-unseal. (1) The unseal sidecar has no service-account
    // token: no token volume reaches it and the Pod mounts none by default. (2) The Secret is rendered without data, so apply
    // never clears the key the provision step patched. (3) The provision step's Role names that one Secret with get and patch only:
    // no create, list, watch or any other verb, no wildcard. (4) Nothing but vault mounts the Secret, and only the custody step
    // holds a Kubernetes API credential.
    const vault = workloads.find(w => w.metadata.name === 'vault');
    const spec = vault && podSpec(vault);
    const sidecar = (spec?.initContainers || []).find(c => c.name === 'unseal');
    if (!sidecar) return fail('the vault Pod needs the unseal sidecar');
    if (sidecar.restartPolicy !== 'Always') fail('the unseal sidecar must be a native sidecar (restartPolicy Always)');
    if (spec.automountServiceAccountToken !== false) fail('the vault Pod must not mount a service-account token by default');
    const tokenVolumes = new Set((spec.volumes || []).filter(v => (v.projected?.sources || []).some(x => x.serviceAccountToken)).map(v => v.name));
    for (const m of sidecar.volumeMounts || []) {
      if (tokenVolumes.has(m.name) || /serviceaccount|ns-kube/.test(m.mountPath)) fail('the unseal sidecar must not mount a service-account token (' + m.name + ')');
    }
    const unsealVolume = (spec.volumes || []).find(v => v.secret?.secretName === 'ns-vault-unseal');
    const users = containersOf(spec).filter(c => (c.volumeMounts || []).some(m => m.name === unsealVolume?.name)).map(c => c.name);
    if (!unsealVolume || users.join() !== 'unseal') fail('only the unseal sidecar mounts ns-vault-unseal (' + users.join() + ')');
    const secret = all.find(m => m.kind === 'Secret' && m.metadata.name === 'ns-vault-unseal');
    if (!secret) fail('the render must create the Secret ns-vault-unseal');
    else if (['data', 'stringData', 'binaryData'].some(f => f in secret)) fail('ns-vault-unseal must render with no data, so an apply never clears the patched key');
    const role = all.find(m => m.kind === 'Role' && m.metadata.name === 'vault-unseal-custody');
    const rules = role?.rules || [];
    const names = [...new Set(rules.flatMap(r => r.resourceNames || []))];
    if (!role || rules.length !== 1 || names.join() !== 'ns-vault-unseal' || rules[0].resources.join() !== 'secrets' || rules[0].apiGroups.join() !== '') fail('the custody Role must name the one Secret ns-vault-unseal and nothing else');
    else if ([...rules[0].verbs].sort().join() !== 'get,patch') fail('the custody Role may only get and patch (found ' + rules[0].verbs.join() + '): no create, list or watch');
    for (const w of workloads) {
      for (const v of podSpec(w).volumes || []) if (v.secret?.secretName === 'ns-vault-unseal' && w !== vault) fail(id(w) + ' mounts ns-vault-unseal');
      if (w.metadata.name === 'provision') {
        const holders = containersOf(podSpec(w)).filter(c => (c.volumeMounts || []).some(m => (podSpec(w).volumes.find(v => v.name === m.name)?.projected?.sources || []).some(x => x.serviceAccountToken))).map(c => c.name);
        if (holders.join() !== 'vault-unseal-custody' || podSpec(w).automountServiceAccountToken !== false) fail('only vault-unseal-custody holds a Kubernetes API credential in the provision Job (' + holders.join() + ')');
      }
    }
    const bindings = all.filter(m => m.kind === 'RoleBinding' && m.roleRef?.name === 'vault-unseal-custody');
    if (bindings.length !== 1 || (bindings[0].subjects || []).map(x => x.name).join() !== 'vault-unseal-custody') fail('the custody Role binds only the vault-unseal-custody ServiceAccount');
  });

  run('container-budgets', fail => {
    const mode = inventory.resourceAccounting || 'limits-v1';
    if (!['limits-v1','requests-v1'].includes(mode)) { fail('unknown resource accounting'); return; }
    for (const w of workloads) for (const c of containersOf(podSpec(w))) for (const group of ['requests','limits']) {
      for (const key of ['cpu','memory','ephemeral-storage']) {
        const value=c.resources?.[group]?.[key];
        if(mode==='requests-v1' && group==='limits' && value===undefined) continue;
        const positive = mode==='limits-v1' ? value && /^[1-9][0-9]*(m|Mi|Gi)?$/.test(value) :
          value!==undefined && /^\+?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+|[numkKMGTPE]|[KMGTPE]i)?$/.test(String(value)) && parseFloat(value)>0;
        if (!positive) fail(id(w)+' container '+c.name+' missing positive '+group+'.'+key);
      }
    }
  });

  run('existing-capacity-profile', fail => {
    if(inventory.profile!=='existing-capacity')return;
    if(inventory.storage.mode==='dynamic')fail('existing-capacity cannot request dynamic storage');
    for(const m of all) {
      if(['PersistentVolumeClaim','PersistentVolume','StorageClass','Ingress'].includes(m.kind))fail(id(m)+' adds a provider resource');
      if(m.kind==='Service'&&(m.spec.type||'ClusterIP')!=='ClusterIP')fail(id(m)+' must be ClusterIP for existing-capacity');
    }
    for(const w of workloads){
      if(w.spec.volumeClaimTemplates?.length)fail(id(w)+' adds dynamic claims');
      if((podSpec(w).volumes||[]).some(v=>v.hostPath))fail(id(w)+' borrows node storage');
      for (const v of podSpec(w).volumes || []) {
        if (id(w) === 'Job/primer' && v.name === 'client-state') continue;
        if (v.emptyDir && !v.emptyDir.sizeLimit) fail(id(w)+' emptyDir '+v.name+' lacks sizeLimit');
      }
    }
  });

  run('postgres-data-checksums', fail => {
    // Decision fixture-data-checksums: the rendered initdb argument follows the inventory's effective choice.
    const choice=inventory.postgresDataChecksums;
    if(!choice||typeof choice.enabled!=='boolean')return fail('inventory lacks postgresDataChecksums');
    const pg=workloads.find(w=>w.kind==='StatefulSet'&&w.metadata.name==='postgres');
    const env=(podSpec(pg).containers.find(c=>c.name==='postgres').env||[]).filter(e=>e.name==='POSTGRES_INITDB_ARGS');
    const on=env.length===1&&env[0].value==='--data-checksums';
    if(on!==choice.enabled||(!on&&env.length))fail('postgres initdb arguments do not match postgresDataChecksums '+JSON.stringify(choice));
    if(inventory.profile==='existing-capacity'&&!choice.enabled&&choice.basis!=='authored')fail('existing-capacity render without data checksums');
  });

  run('provision-boundary', fail => {
    // Secrets flow in, never out (decision provisioning-secrets-in): the provision Job consumes
    // seeded credentials, holds nothing for export, and no workload waits for an acknowledgement.
    const job=workloads.find(w=>w.metadata.name==='provision');
    if(job?.spec.backoffLimit!==0||!job?.spec.activeDeadlineSeconds)fail('provision requires no retry and a finite deadline');
    const spec=podSpec(job);
    if((spec.initContainers||[]).map(c=>c.name).join(',')!=='wait-stores,bootstrap,vault-unseal-custody'||spec.containers.map(c=>c.name).join(',')!=='vault-kubernetes-auth')
      fail('provision must run the registry bootstrap followed by Kubernetes auth');
    if((spec.volumes||[]).some(v=>v.name==='ownership-grants'))fail('C2 already owns admin grants; historical overlay is refused');
    const credentialMounts=['postgres-password','credentials-postgres','credentials-vault','credentials-seal','credentials-migration'];
    if (containersOf(spec).filter(c => c.volumeMounts.some(v => credentialMounts.includes(v.name))).map(c => c.name).join() !== 'bootstrap')
      fail('only the SQL bootstrap container may mount the setup credentials');
    for (const w of workloads) {
      if (w.metadata.name !== 'provision' && (podSpec(w).volumes || []).some(v => /^ns-credentials-/.test(v.secret?.secretName || ''))) fail(id(w) + ' mounts the seeded provisioning credentials');
      for (const c of containersOf(podSpec(w))) if (c.name === 'done' || /\.exported|\.ready\b|candidate-documents/.test(JSON.stringify([c.command, c.args, c.readinessProbe])))
        fail(id(w) + ' container ' + c.name + ' holds output for export');
    }
    const primer=workloads.find(w=>w.metadata.name==='primer');
    if(primer?.spec.suspend!==true || primer?.spec.backoffLimit!==0 || !primer?.spec.activeDeadlineSeconds)fail('primer must be an explicit suspended finite no-retry Job');
    const primerSpec = podSpec(primer);
    if (!primerSpec.volumes.some(v => v.name === 'client-state')) fail('lab client results need their own volume');
    if (primerSpec.volumes.some(v => v.secret && v.secret.secretName !== 'ns-config-primer'))
      fail('the lab client mounts only its unprivileged source documents');
    if (workloads.some(w => w.metadata.name === 'verification')) fail('platform verification is retired; no verification Job');
    const admin = workloads.find(w => w.metadata.name === 'admin');
    const adminSpec = podSpec(admin);
    if ((adminSpec.volumes.find(v => v.name === 'secret-admin')?.secret.items || []).some(item => item.path.startsWith('verification/'))) fail('admin mounts retired verification documents');
    if (!adminSpec.containers[0].env.some(e => e.name === 'NODE_EXTRA_CA_CERTS') ||
        !adminSpec.containers[0].volumeMounts.some(v => v.name === 'ns-ca')) fail('admin requires the scoped Vault CA mount');
    const sqlPolicy = all.find(m => m.kind === 'NetworkPolicy' && m.metadata.name === 'postgres-from-app');
    const sqlPeers = sqlPolicy.spec.ingress.flatMap(rule => rule.from.map(peer => peer.podSelector?.matchLabels?.['app.kubernetes.io/component']));
    if (sqlPeers.includes('operator')) fail('operator network policy must not admit direct PostgreSQL traffic');
    if (!sqlPeers.includes('ui'))
      fail('UI registry identity needs scoped PostgreSQL ingress');
    for(const role of ['api','realtime','evaluator','tenant-admin','admin']){
      const spec=podSpec(workloads.find(w=>w.metadata.name===role||setOf(w,role)));
      const container=spec.containers.find(c=>c.name===role);
      if(!container.volumeMounts.some(v=>v.name==='secret-'+role&&v.mountPath==='/run/ns-config'&&v.readOnly))fail(role+' needs its projected Secret');
    }
  });

  // C1(3), C6(3) (device-status seal job, ruled 2026-12-01): an hourly CronJob at a minute offset that is not :00 or a multiple
  // of 5, one run at a time, with deadlines, running core's command with the lifecycle namespace; its two dedicated logins reach it
  // by Secret reference and no other workload references or mounts them.
  run('seal-job', fail => {
    const jobs = all.filter(m => m.kind === 'CronJob');
    if (jobs.length !== 1 || jobs[0].metadata.name !== 'devicestatus-seal') return fail('exactly one CronJob, devicestatus-seal, expected; found ' + jobs.map(j => j.metadata.name).join(',') + '.');
    const job = jobs[0], spec = job.spec, pod = spec.jobTemplate.spec.template.spec, container = pod.containers[0];
    const [minute, ...rest] = String(spec.schedule).split(' ');
    if (rest.join(' ') !== '* * * *' || !/^[0-9]+$/.test(minute) || Number(minute) > 59 || Number(minute) === 0 || Number(minute) % 5 === 0) fail('schedule must be hourly at a minute that is neither 0 nor a multiple of 5: ' + spec.schedule);
    if (spec.concurrencyPolicy !== 'Forbid') fail('concurrencyPolicy must be Forbid');
    if (!Number.isSafeInteger(spec.startingDeadlineSeconds) || spec.startingDeadlineSeconds < 1 || spec.startingDeadlineSeconds >= 3600) fail('startingDeadlineSeconds must be set and below the hourly period');
    const active = spec.jobTemplate.spec.activeDeadlineSeconds;
    if (!Number.isSafeInteger(active) || active < 1 || active >= 3600) fail('activeDeadlineSeconds must be set and below the hourly period');
    if (spec.jobTemplate.spec.backoffLimit !== 0 || pod.restartPolicy !== 'Never') fail('a failed run is not retried inside the hour');
    if (pod.containers.length !== 1 || (pod.initContainers || []).length) fail('one container');
    if (JSON.stringify(container.command) !== JSON.stringify(['node', 'scripts/seal-devicestatus.js'])) fail('command must be node scripts/seal-devicestatus.js');
    const refs = Object.fromEntries((container.env || []).map(e => [e.name, e.valueFrom?.secretKeyRef]));
    for (const [name, key] of [['NS_DEVICESTATUS_SEAL_URI', 'ns_devicestatus_seal_uri'], ['NS_DEVICESTATUS_SEAL_OWNER_URI', 'ns_devicestatus_seal_owner_uri']]) {
      if (refs[name]?.name !== 'ns-config-seal' || refs[name]?.key !== key) fail(name + ' must come from Secret ns-config-seal key ' + key);
    }
    if ((container.env || []).length !== 2 || (container.envFrom || []).length) fail('the seal job takes exactly its two connection strings');
    if ((pod.volumes || []).some(v => v.secret)) fail('the seal job mounts no Secret volume');
    for (const w of workloads) {
      if (w === job) continue;
      const p = podSpec(w);
      for (const v of p.volumes || []) if (v.secret?.secretName === 'ns-config-seal') fail(id(w) + ' mounts ns-config-seal');
      for (const c of containersOf(p)) for (const e of c.env || []) if (e.valueFrom?.secretKeyRef?.name === 'ns-config-seal') fail(id(w) + ' container ' + c.name + ' references ns-config-seal');
      if (w.metadata.name !== 'provision' && (p.volumes || []).some(v => v.secret?.secretName === 'ns-credentials-seal')) fail(id(w) + ' mounts ns-credentials-seal');
    }
    const provision = podSpec(workloads.find(w => w.metadata.name === 'provision'));
    const mounts = containersOf(provision).filter(c => (c.volumeMounts || []).some(v => v.name === 'credentials-seal')).map(c => c.name);
    if (mounts.join() !== 'bootstrap' || provision.volumes.find(v => v.name === 'credentials-seal')?.secret?.secretName !== 'ns-credentials-seal') fail('only the bootstrap container mounts ns-credentials-seal');
    const sql = all.find(m => m.kind === 'NetworkPolicy' && m.metadata.name === 'postgres-from-app');
    if (!sql.spec.ingress.flatMap(rule => rule.from.map(peer => peer.podSelector?.matchLabels?.['app.kubernetes.io/component'])).includes('devicestatus-seal')) fail('the seal job needs PostgreSQL ingress');
  });

  return results;
}

function main () {
  const opts = args(process.argv.slice(2));
  const all = manifests(tk(opts.root, opts.env));
  const inventory = tk(opts.root, opts.env, ['-e', 'inventory']);
  const envMain = { sourceCommit: inventory.sourceCommit };
  const results = checks(all, inventory, opts.compose, envMain);
  let failed = 0;
  for (const r of results) {
    if (!r.failures.length) process.stdout.write('ok   ' + r.name + '\n');
    for (const f of r.failures) { failed++; process.stdout.write('FAIL ' + r.name + ': ' + f + '\n'); }
  }
  process.stdout.write(all.length + ' manifests, ' + results.length + ' checks, ' + failed + ' failures\n');
  process.exitCode = failed ? 1 : 0;
}
if (require.main === module) main();
module.exports = { checks, manifests };
