'use strict';
// Decision option A (stock image boundary, 2026-12-18): every serving process runs the stock core image with core's own
// command; the deployment tooling image (FROM the stock image, plus this repository's Compose tree) runs only the one-shot
// Jobs that execute this repository's code. Render check with red controls (stock-image-roles, source-command-identity).
const test = require('node:test'), assert = require('node:assert/strict'), path = require('node:path'), { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..'), composeDir = path.resolve(root, '../compose/multitenant');
const { checks, manifests } = require('./invariants');
const show = expression => JSON.parse(execFileSync('tk', ['eval', 'environments/synthetic', ...(expression ? ['-e', expression] : [])], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 }));
const rendered = show(), inventory = show('inventory');
const failing = value => checks(manifests(value), inventory, composeDir, {}).filter(r => ['stock-image-roles', 'source-command-identity'].includes(r.name) && r.failures.length).map(r => r.name).sort();
const containers = value => manifests(value).flatMap(w => {
  const spec = w.kind === 'CronJob' ? w.spec.jobTemplate.spec.template.spec : w.spec?.template?.spec;
  return spec ? [...(spec.initContainers || []), ...(spec.containers || [])].map(c => ({ w, c })) : [];
});
const find = (value, kind, name, container) => containers(value).find(x => x.w.kind === kind && x.w.metadata.name === name && x.c.name === container).c;
const copy = () => JSON.parse(JSON.stringify(rendered));

test('serving roles run the stock image with nightscout multitenant <role>; deployment code runs only in tooling-image Jobs', () => {
  assert.deepEqual(failing(rendered), []);
  const serving = containers(rendered).filter(x => ['Deployment', 'StatefulSet'].includes(x.w.kind) && x.c.image === inventory.images.app);
  const commands = Object.fromEntries(serving.map(x => [x.w.metadata.name, x.c.command.filter(a => !a.startsWith('--max-old-space-size='))]));
  for (const role of ['api', 'tenant-admin', 'admin', 'ui']) assert.deepEqual(commands[role], ['node', 'bin/nightscout.js', 'multitenant', role]);
  assert.deepEqual(find(rendered, 'Job', 'provision', 'bootstrap').image, inventory.images.tooling);
  assert.deepEqual(find(rendered, 'Job', 'primer', 'primer').image, inventory.images.tooling);
  assert.equal(find(rendered, 'CronJob', 'devicestatus-seal', 'devicestatus-seal').image, inventory.images.app, 'the seal job ships in the stock image');
  assert.ok(!containers(rendered).some(x => x.w.kind !== 'Job' && x.c.image === inventory.images.tooling));
});

test('red controls: a serving role on the tooling image, a deploy entrypoint, or a deploy step on the stock image fail the render invariant', () => {
  let value = copy(); find(value, 'Deployment', 'api', 'api').image = inventory.images.tooling;
  assert.deepEqual(failing(value), ['source-command-identity', 'stock-image-roles']);
  value = copy(); find(value, 'Deployment', 'ui', 'ui').command = ['node', '-r', './deploy/multitenant/load-env.js', 'deploy/multitenant/ui.js'];
  assert.deepEqual(failing(value), ['stock-image-roles']);
  value = copy(); find(value, 'Job', 'provision', 'bootstrap').image = inventory.images.app;
  assert.deepEqual(failing(value), ['stock-image-roles']);
});
