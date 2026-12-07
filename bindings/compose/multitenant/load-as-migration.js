#!/usr/bin/env node
'use strict';

// The cohort history loader as the legacy move controller runs it (core C6(3): the load is admin's child and
// writes as the migration login, a member of nightscout_migration).
// Admin's NS_MIGRATION_LOADER names this file:
//   NS_MIGRATION_LOADER="node deploy/multitenant/load-as-migration.js"
// The controller appends `--tenant <uuid> --source <url> --out <dir> [--window <from>/<to>]` and passes the tenant's
// root secret as NS_LOAD_SOURCE_CREDENTIAL (core lib/legacy-move/tools.js). This file adds the loader's target and runs
// core's `nightscout load` in process:
//   NS_LOAD_TARGET_PG   admin's NS_MIGRATION_PG, resolved as admin resolves it (the variable, its _FILE, or
//                       ns_migration_pg under NS_SECRETS_DIR): the migration login's connection. Nothing is
//                       rendered or written; the value lives only in this process's environment.
//   NS_LOAD_EVALUATOR   the evaluator's writer-driven pending row, as every writer marks it
// An explicit NS_LOAD_EVALUATOR wins. When no migration connection is found, the target stays unset and core's
// loader answers its own receipt LOAD_TARGET_UNCONFIGURED.
const settings = require('../../lib/server/serve/deployment-settings');

function targetEnv (env) {
  const out = {};
  const connection = settings.secret(env, 'NS_MIGRATION_PG');
  if (connection) out.NS_LOAD_TARGET_PG = connection;
  // core deployment-settings pendingBinding: <evaluator consumer>-completed.
  if (!env.NS_LOAD_EVALUATOR) out.NS_LOAD_EVALUATOR = JSON.stringify({ consumer: settings.IDENTITY.evaluatorConsumer + '-completed' });
  return { ...env, ...out };
}

if (require.main === module) {
  require('../../lib/cli/commands/load').run(process.argv.slice(2), { stdout: process.stdout, stderr: process.stderr, env: targetEnv(process.env) })
    .then(code => { process.exitCode = code; }, () => { process.exitCode = 1; });
}
module.exports = { targetEnv };
