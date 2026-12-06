'use strict';
// DAY2-RESILIENCE: role memory that fits the node (limit 1.75 x request, V8 heap 0.75 x limit, on every long-running Node role),
// and Vault that unseals itself after a restart (the unseal key alone in Secret ns-vault-unseal, an unseal sidecar with no
// service-account token, the provision step vault-unseal-custody whose Role names that one Secret with get and patch only).
// Offline: renders with `tk eval`, reads no cluster. Each property has a red control: break it, see check/invariants.js fail.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..'), inputs = JSON.parse(fs.readFileSync(path.join(root, 'environments/synthetic/inputs.json')));
const composeDir = path.resolve(root, '../compose/multitenant');
const { checks, manifests } = require('./invariants');
const { custody, input, unsealKey } = require('../ops/vault-unseal-custody');
const { deploymentSecret } = require('../scripts/cold-backup');

function render (overrides) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-k8s-day2-'));
  try {
    fs.mkdirSync(path.join(dir, 'environments/test'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'jsonnetfile.json'), '{"version":1,"dependencies":[],"legacyImports":true}');
    fs.copyFileSync(path.join(root, 'environments/synthetic/spec.json'), path.join(dir, 'environments/test/spec.json'));
    fs.writeFileSync(path.join(dir, 'environments/test/main.jsonnet'), `local ns=import ${JSON.stringify(path.join(root, 'lib/ns/nightscout.libsonnet'))};ns.new(std.mergePatch(${JSON.stringify(inputs)},${JSON.stringify(overrides)}))`);
    const r = spawnSync('tk', ['eval', 'environments/test'], { cwd: dir, encoding: 'utf8', maxBuffer: 64 << 20 });
    if (r.status !== 0) return { status: r.status, error: r.stderr };
    const inv = spawnSync('tk', ['eval', 'environments/test', '-e', 'inventory'], { cwd: dir, encoding: 'utf8', maxBuffer: 64 << 20 });
    return { status: inv.status, error: inv.stderr, value: JSON.parse(r.stdout), inventory: JSON.parse(inv.stdout) };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const failing = (value, inventory, only) => checks(manifests(value), inventory, composeDir, {}).filter(x => x.failures.length && (!only || x.name === only)).map(x => x.name + ': ' + x.failures.join('; ')).join('\n');
const miB = q => Number(q.slice(0, -2)) * (q.endsWith('Gi') ? 1024 : 1);

const tiers = [['3k', 3000], ['10k', 10000]];
for (const [tier, tenantCount] of tiers) {
  test(`${tier} tier: every long-running Node role has limit >= request and heap <= 0.75 x limit; the node-level invariant is green`, () => {
    const r = render({ postgresSizing: tier, tenantCount, storage: { mode: 'dynamic' }, profile: 'standard' });
    assert.equal(r.status, 0, r.error);
    assert.equal(failing(r.value, r.inventory), '');
    const seen = [];
    for (const m of manifests(r.value)) {
      if (!['Deployment', 'StatefulSet'].includes(m.kind)) continue;
      for (const c of m.spec.template.spec.containers) {
        if (c.command?.[0] !== 'node') continue;
        const request = miB(c.resources.requests.memory), limit = miB(c.resources.limits.memory), heap = Number(c.command[1].split('=')[1]);
        assert.ok(limit >= request, m.metadata.name + ' limit at least request');
        assert.ok(heap <= 0.75 * limit, m.metadata.name + ' heap at most 0.75 x limit');
        assert.equal(limit, Math.ceil(1.75 * request), m.metadata.name);
        assert.equal(heap, Math.floor(0.75 * limit), m.metadata.name);
        seen.push(c.name);
      }
    }
    assert.deepEqual([...new Set(seen)].sort(), ['admin', 'api', 'evaluator', 'realtime', 'tenant-admin', 'ui']);
    // The non-Node roles: edge limit 2 x request, vault 256Mi, the sidecar 64Mi, PostgreSQL 1.25 x request.
    const limits = Object.fromEntries(manifests(r.value).filter(m => ['Deployment', 'StatefulSet'].includes(m.kind)).flatMap(m => [...(m.spec.template.spec.initContainers || []), ...m.spec.template.spec.containers].filter(c => ['nginx', 'vault', 'unseal', 'postgres'].includes(c.name)).map(c => [c.name, [c.resources.requests.memory, c.resources.limits.memory]])));
    assert.equal(miB(limits.nginx[1]), 2 * miB(limits.nginx[0]));
    assert.deepEqual(limits.vault, ['128Mi', '256Mi']);
    assert.deepEqual(limits.unseal, ['16Mi', '64Mi']);
    assert.equal(miB(limits.postgres[1]), Math.ceil(1.25 * miB(limits.postgres[0])));
  });
}

test('red controls: a heap above 0.75 x the limit, a limit below the request, or a missing limit fails the render invariant', () => {
  const r = render({ postgresSizing: '3k', tenantCount: 3000, storage: { mode: 'dynamic' }, profile: 'standard' });
  const api = r.value.components.api.deployment.spec.template.spec.containers.find(c => c.name === 'api');
  const limit = miB(api.resources.limits.memory), keep = [api.command, api.resources.limits];
  assert.equal(failing(r.value, r.inventory, 'memory-limits'), '');
  api.command = ['node', '--max-old-space-size=' + (Math.floor(0.75 * limit) + 1), ...api.command.slice(2)];
  assert.match(failing(r.value, r.inventory, 'memory-limits'), /api V8 heap ceiling \d+ MiB is above 0.75 x its memory limit/);
  api.command = keep[0];
  api.resources.limits = { memory: '100Mi' };
  assert.match(failing(r.value, r.inventory, 'memory-limits'), /api needs a memory limit \(100Mi\) at or above its request/);
  api.resources.limits = keep[1];
  assert.equal(failing(r.value, r.inventory), '', 'restored');
  // The render itself refuses an authored limit below the request, and the heap follows an authored limit.
  assert.match(render({ resources: { api: { limits: { memory: '10Mi' } } } }).error, /resources\.api\.limits\.memory 10Mi is below its memory request/);
  const authored = render({ resources: { api: { limits: { memory: '4Gi' } } } });
  assert.equal(authored.value.components.api.deployment.spec.template.spec.containers.find(c => c.name === 'api').command[1], '--max-old-space-size=3072');
});

test('red control: a long-running non-Node role (edge, vault, postgres) without a limit fails long-running-limits; a one-shot Job is exempt', () => {
  const r = render({});
  assert.equal(failing(r.value, r.inventory, 'long-running-limits'), '');
  for (const [obj, name] of [[r.value.edge.deployment, 'nginx'], [r.value.vault.statefulset, 'vault'], [r.value.postgres.statefulset, 'postgres']]) {
    const c = obj.spec.template.spec.containers.find(x => x.name === name), keep = c.resources.limits;
    delete c.resources.limits;
    assert.match(failing(r.value, r.inventory, 'long-running-limits'), new RegExp('long-running role ' + name + ' needs a memory limit'));
    c.resources.limits = keep;
  }
  assert.equal(r.value.provision.job.spec.template.spec.initContainers.find(c => c.name === 'bootstrap').resources.limits, undefined, 'Job steps carry no limit');
  assert.equal(failing(r.value, r.inventory), '', 'restored');
});

test('vault Pod: the unseal sidecar mounts the key, has no service-account token, and only the server holds one', () => {
  const r = render({});
  assert.equal(r.status, 0, r.error);
  assert.equal(failing(r.value, r.inventory, 'vault-unseal'), '');
  const spec = r.value.vault.statefulset.spec.template.spec;
  const sidecar = spec.initContainers.find(c => c.name === 'unseal');
  assert.equal(sidecar.restartPolicy, 'Always');
  // The CLI's `operator unseal` has no stdin form: `-` reached Vault as the key (reproduced on the pinned image, 400).
  const script = sidecar.command.join(' ');
  assert.match(script, /vault write -f sys\/unseal key=@\/run\/ns-unseal\/key/);
  assert.doesNotMatch(script, /operator unseal -/);
  assert.match(script, /unseal failed: /);
  assert.equal(spec.automountServiceAccountToken, false);
  assert.deepEqual(sidecar.volumeMounts.map(m => m.name).sort(), ['ns-ca', 'unseal']);
  assert.deepEqual(sidecar.env.map(e => e.name).sort(), ['VAULT_ADDR', 'VAULT_CACERT', 'VAULT_TLS_SERVER_NAME']);
  assert.deepEqual(spec.containers[0].volumeMounts.filter(m => m.name === 'kube-api').map(m => m.mountPath), ['/var/run/secrets/kubernetes.io/serviceaccount']);
  assert.equal(spec.volumes.find(v => v.name === 'unseal').secret.secretName, 'ns-vault-unseal');
  // Red controls.
  const keep = sidecar.volumeMounts.slice();
  sidecar.volumeMounts.push({ name: 'kube-api', mountPath: '/var/run/secrets/kubernetes.io/serviceaccount', readOnly: true });
  assert.match(failing(r.value, r.inventory, 'vault-unseal'), /unseal sidecar must not mount a service-account token \(kube-api\)/);
  sidecar.volumeMounts = keep;
  spec.automountServiceAccountToken = true;
  assert.match(failing(r.value, r.inventory, 'vault-unseal'), /must not mount a service-account token by default/);
  spec.automountServiceAccountToken = false;
  const other = r.value.postgres.statefulset.spec.template.spec;
  other.volumes.push({ name: 'peek', secret: { secretName: 'ns-vault-unseal' } });
  assert.match(failing(r.value, r.inventory, 'vault-unseal'), /StatefulSet\/postgres mounts ns-vault-unseal/);
  other.volumes.pop();
  assert.equal(failing(r.value, r.inventory, 'vault-unseal'), '', 'restored');
});

test('custody Role names the one Secret with get and patch only; the Secret renders with no data; only the custody step holds an API credential', () => {
  const r = render({});
  assert.equal(r.status, 0, r.error);
  const all = manifests(r.value), role = all.find(m => m.kind === 'Role' && m.metadata.name === 'vault-unseal-custody');
  assert.deepEqual(role.rules, [{ apiGroups: [''], resources: ['secrets'], resourceNames: ['ns-vault-unseal'], verbs: ['get', 'patch'] }]);
  const secret = all.find(m => m.kind === 'Secret' && m.metadata.name === 'ns-vault-unseal');
  assert.deepEqual(Object.keys(secret).sort(), ['apiVersion', 'kind', 'metadata', 'type']);
  const job = r.value.provision.job.spec.template.spec;
  assert.equal(job.serviceAccountName, 'vault-unseal-custody');
  assert.equal(job.automountServiceAccountToken, false);
  assert.deepEqual(job.initContainers.map(c => c.name), ['wait-stores', 'bootstrap', 'vault-unseal-custody']);
  const holders = [...job.initContainers, ...job.containers].filter(c => c.volumeMounts.some(m => m.name === 'kube-api')).map(c => c.name);
  assert.deepEqual(holders, ['vault-unseal-custody']);
  assert.ok(r.value.provision.scripts.data['vault-unseal-custody.js'].includes('merge-patch+json'), 'the script ships in the provision-scripts ConfigMap');
  // Red controls: each widening is named by the invariant.
  const verbs = role.rules[0].verbs;
  for (const extra of ['create', 'list', 'watch', 'update', 'delete']) {
    role.rules[0].verbs = [...verbs, extra];
    assert.match(failing(r.value, r.inventory, 'vault-unseal'), /custody Role may only get and patch/, extra);
  }
  role.rules[0].verbs = verbs;
  role.rules[0].resourceNames = ['ns-vault-unseal', 'ns-signing-secret'];
  assert.match(failing(r.value, r.inventory, 'vault-unseal'), /custody Role must name the one Secret/);
  role.rules[0].resourceNames = ['ns-vault-unseal'];
  secret.data = { key: 'AAAA' };
  assert.match(failing(r.value, r.inventory, 'vault-unseal'), /must render with no data/);
  assert.match(failing(r.value, r.inventory, 'secrets-by-reference'), /Secret\/ns-vault-unseal is rendered/);
  delete secret.data;
  assert.equal(failing(r.value, r.inventory), '', 'restored');
});

test('a cold backup never carries the unseal Secret: a restore re-derives it through the provision step', () => {
  assert.equal(deploymentSecret('ns-vault-unseal'), false);
  for (const name of ['ns-postgres-password', 'ns-ca', 'ns-vault-tls', 'ns-signing-secret', 'ns-config-api', 'ns-credentials-vault']) assert.equal(deploymentSecret(name), true, name);
});

// The step against a fake API server: GET then PATCH of the one Secret; never a create; never prints the key.
const KEY = 'dGVzdC1zeW50aGV0aWMtdW5zZWFsLWtleS1ub3QtcmVhbA==';
function fake (secret) {
  const calls = [];
  const fetchFake = async (url, init) => {
    calls.push({ method: init.method, url, auth: init.headers.Authorization, type: init.headers['Content-Type'], body: init.body });
    const reply = (status, body) => ({ status, ok: status < 300, body: { cancel: async () => {} }, json: async () => body });
    if (init.method === 'GET') return secret === null ? reply(404, {}) : reply(200, secret);
    if (init.method === 'PATCH') return reply(200, {});
    return reply(405, {});
  };
  return { calls, fetchFake };
}
const opts = { api: 'https://kube.invalid', namespace: 'ns-test', secret: 'ns-vault-unseal', tokenFile: '/t', initFile: '/i' };
const files = { '/i': JSON.stringify({ keys_base64: [KEY], root_token: 'not-a-real-root-token' }), '/t': 'synthetic-token\n' };
const deps = (f, out) => ({ fetch: f.fetchFake, readFile: file => files[file], write: text => out.push(text) });

test('custody step: writes the key into the empty Secret by merge patch, leaves a matching Secret alone, replaces a stale key', async () => {
  for (const [secret, state, patches] of [[{ data: {} }, 'written', 1], [{}, 'written', 1], [{ data: { key: Buffer.from(KEY).toString('base64') } }, 'unchanged', 0], [{ data: { key: Buffer.from('stale').toString('base64') } }, 'replaced', 1]]) {
    const f = fake(secret), out = [];
    assert.equal(await custody(opts, deps(f, out)), state);
    assert.deepEqual(f.calls.map(c => c.method), patches ? ['GET', 'PATCH'] : ['GET']);
    assert.ok(f.calls.every(c => c.url === 'https://kube.invalid/api/v1/namespaces/ns-test/secrets/ns-vault-unseal' && c.auth === 'Bearer synthetic-token'));
    if (patches) {
      assert.equal(f.calls[1].type, 'application/merge-patch+json');
      assert.deepEqual(JSON.parse(f.calls[1].body), { data: { key: Buffer.from(KEY).toString('base64') } }, 'the key alone, never the root token');
    }
    assert.ok(!out.join('').includes(KEY) && !out.join('').includes('not-a-real-root-token'), 'nothing prints the key or the root token');
  }
});

test('custody step: an absent Secret is a refusal (the step has no create), and a refused patch or a bad init document fails', async () => {
  const absent = fake(null);
  await assert.rejects(custody(opts, deps(absent, [])), { code: 'VAULT_UNSEAL_SECRET_ABSENT' });
  assert.deepEqual(absent.calls.map(c => c.method), ['GET'], 'no POST');
  const refused = fake({ data: {} });
  const denied = { ...refused, fetchFake: async (url, init) => init.method === 'PATCH' ? { status: 403, ok: false, body: { cancel: async () => {} } } : refused.fetchFake(url, init) };
  await assert.rejects(custody(opts, deps(denied, [])), { code: 'VAULT_UNSEAL_SECRET_PATCH_REFUSED' });
  for (const bad of ['{}', '{"keys_base64":[]}', '{"keys_base64":["a","b"]}', 'not json', '{"keys_base64":["short"]}']) assert.throws(() => unsealKey(bad), { code: 'VAULT_UNSEAL_CUSTODY_STATE_INVALID' }, bad);
  assert.throws(() => input({}), { code: 'VAULT_UNSEAL_CUSTODY_BINDING_INVALID' });
  assert.equal(input({ NS_UNSEAL_NAMESPACE: 'ns-test' }).secret, 'ns-vault-unseal');
});
