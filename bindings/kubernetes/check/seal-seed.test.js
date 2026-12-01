'use strict';
// scripts/secrets.sh seal-seed (a namespace restored from before the seal logins): with kubectl and docker stubbed, it
// creates ns-credentials-seal and ns-config-seal and nothing else, creates nothing when both exist, refuses when one does.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..'), multitenant = path.resolve(root, '../compose/multitenant');

function run (existing) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-k8s-sealseed-'));
  try {
    const bin = path.join(dir, 'bin'), state = path.join(dir, 'state'), app = path.join(dir, 'app');
    fs.mkdirSync(bin); fs.mkdirSync(state); fs.mkdirSync(path.join(app, 'deploy'), { recursive: true });
    fs.cpSync(multitenant, path.join(app, 'deploy/multitenant'), { recursive: true });
    for (const name of ['lib', 'migrations', 'node_modules']) fs.symlinkSync(path.resolve(process.env.NS_TEST_CORE || '', name), path.join(app, name));
    for (const name of existing) fs.writeFileSync(path.join(state, name), '');
    const calls = path.join(dir, 'calls');
    // kubectl: records calls; `get namespace` answers the run id; `get secret X` succeeds when state/X exists; create makes it.
    fs.writeFileSync(path.join(bin, 'kubectl'), `#!/bin/bash
echo "$*" >> ${calls}
case "$*" in
  *"get namespace"*) printf run-1;;
  *"get secret"*) [ -f ${state}/\${@: -1} ] ;;
  *"create secret generic"*) for a in "$@"; do [ "$a" = generic ] && n=1 && continue; [ -n "$n" ] && touch ${state}/$a && break; done;;
esac
`, { mode: 0o755 });
    // docker: runs the overlay script on the host in the stub application tree.
    fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/bash
seed=$(printf '%s\\n' "$@" | grep -o '^[^:]*:/seed$' | cut -d: -f1)
cd ${app} && NS_SEED_ROOT=$seed exec node ${path.join(root, 'ops/seal-seed.cjs')}
`, { mode: 0o755 });
    const r = spawnSync('bash', [path.join(root, 'scripts/secrets.sh'), 'seal-seed', 'ns', 'image'], {
      encoding: 'utf8', env: { PATH: bin + ':' + process.env.PATH, NS_KUBE_CONTEXT: 'ctx', NS_RUN_ID: 'run-1', NS_STORAGE_KEYS_NAMESPACE: 'nsdemo_storage_keys' } });
    return { r, created: fs.readdirSync(state).filter(name => !existing.includes(name)).sort(), calls: fs.readFileSync(calls, 'utf8') };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('seal-seed creates exactly the two seal Secrets, labelled to the run', { skip: !process.env.NS_TEST_CORE }, () => {
  const { r, created, calls } = run(['ns-postgres-password', 'ns-credentials-postgres']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(created, ['ns-config-seal', 'ns-credentials-seal']);
  assert.match(r.stdout, /"state":"seal-seeded"/);
  assert.match(calls, /label secret ns-credentials-seal ns-config-seal nightscout.org\/run-id=run-1/);
  assert.ok(!/ns-credentials-postgres|ns-config-api|ns-signing/.test(calls.split('\n').filter(l => /create|label|delete|replace|patch/.test(l)).join('\n')));
});

test('seal-seed is a no-op when both exist and refuses when exactly one does', { skip: !process.env.NS_TEST_CORE }, () => {
  const both = run(['ns-credentials-seal', 'ns-config-seal']);
  assert.equal(both.r.status, 0, both.r.stderr);
  assert.deepEqual(both.created, []);
  assert.match(both.r.stdout, /seal-present/);
  assert.ok(!/create secret/.test(both.calls));
  const one = run(['ns-config-seal']);
  assert.equal(one.r.status, 65);
  assert.match(one.r.stderr, /exactly one/);
  assert.deepEqual(one.created, []);
});
