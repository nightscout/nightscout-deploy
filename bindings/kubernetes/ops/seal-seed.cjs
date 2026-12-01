'use strict';

// Runs in the application image with no network (scripts/secrets.sh seal-seed): for a namespace whose other Secrets
// already exist, e.g. a fixture restored from before the seal logins. Makes the seal job's two passwords and its role
// document, and nothing else; no other role's credential is read or written.
const path = require('node:path');

function main (env = process.env) {
  const app = process.cwd(), root = env.NS_SEED_ROOT || '/seed';
  process.umask(0o077);
  const binding = path.join(app, 'deploy/multitenant');
  const seal = require(path.join(binding, 'seal')), render = require(path.join(binding, 'render'));
  const credentials = path.join(root, 'credentials'), output = path.join(root, 'roles');
  require('node:fs').mkdirSync(credentials, { recursive: true, mode: 0o700 });
  const added = seal.addSeed(credentials);
  const input = render.input({ ...env, NS_CREDENTIALS_DIR: credentials, NS_RENDER_OUTPUT: output });
  const rendered = seal.render({ output, credentials, l: require(path.join(binding, 'config')).layout(), postgres: input.postgres, write: render.write });
  return { ...added, documents: rendered };
}
if (require.main === module) {
  try { console.log(JSON.stringify(main())); }
  catch (error) { console.error(JSON.stringify({ error: error.code || 'K8S_SEAL_SEED_FAILED' })); process.exitCode = 1; }
}
module.exports = { main };
