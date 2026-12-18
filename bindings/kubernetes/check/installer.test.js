'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), path = require('node:path');
const { execFileSync } = require('node:child_process');
test('admin uses its mounted Secret and pod IP; the ui mounts its Secret directly and runs core\'s command', () => {
  const root = path.resolve(__dirname, '..');
  const rendered = JSON.parse(execFileSync('tk', ['eval', 'environments/synthetic'], { cwd: root }));
  const {documents} = JSON.parse(execFileSync('tk', ['eval', 'environments/synthetic', '-e', 'inventory'], { cwd: root }));
  assert.deepEqual(Object.keys(documents).filter(role => documents[role].includes('ns_owner_settings_pg')), ['tenant-admin']);
  const owner = rendered.components['tenant-admin'].deployment.spec.template.spec;
  assert(owner.volumes.some(v => v.name === 'secret-tenant-admin' && v.secret.secretName === 'ns-config-tenant-admin'));
  assert(owner.containers[0].volumeMounts.some(m => m.name === 'secret-tenant-admin' && m.mountPath === '/run/ns-config' && m.readOnly));
  const admin = rendered.admin.deployment.spec.template.spec;
  // One init container: the Vault Agent sidecar for provisioning's token, read from its sink.
  assert.deepEqual(admin.initContainers.map(c => [c.name, c.restartPolicy, c.args.at(-1)]), [['vault-agent', 'Always', '-config=/vault/config/admin.hcl']]);
  assert.equal(admin.serviceAccountName, 'ns-admin');
  const app = admin.containers[0];
  assert.equal(app.env.find(row => row.name === 'NS_VAULT_TOKEN_FILE').value, '/run/ns-vault/token');
  assert.equal(app.env.find(row => row.name === 'ADMIN_HOSTNAME').valueFrom.fieldRef.fieldPath, 'status.podIP');
  assert(app.volumeMounts.some(m => m.name === 'secret-admin' && m.mountPath === '/run/ns-config' && m.readOnly));
  // The stock image's ui reads UI_PUBLIC_CONFIG and the registry login as a secret file (<NS_SECRETS_DIR>/ns_ui_registry_pg,
  // default /run/ns-config): no preloader, no copy into a private directory.
  const ui = rendered.ui.deployment.spec.template.spec;
  assert.equal(ui.initContainers, undefined);
  assert.deepEqual(ui.containers[0].command.filter(a => !a.startsWith('--max-old-space-size=')), ['node', 'bin/nightscout.js', 'multitenant', 'ui']);
  assert(ui.containers[0].volumeMounts.some(m => m.name === 'secret-ui' && m.mountPath === '/run/ns-config' && m.readOnly && !m.subPath));
  assert.deepEqual(ui.volumes.find(v => v.name === 'secret-ui').secret, { secretName: 'ns-config-ui', defaultMode: 288 });
  assert.equal(ui.containers[0].env.find(row => row.name === 'UI_PUBLIC_CONFIG').value, '/run/ns-config/config.json');
  assert.deepEqual(documents.ui, ['ns_ui_registry_pg', 'config.json']);
});
