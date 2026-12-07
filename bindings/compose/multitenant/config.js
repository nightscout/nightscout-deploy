'use strict';

// Explicit synthetic deployment plan. No database, network or filesystem I/O.
const clinical = Object.freeze(['entries','treatments','devicestatus','profile','food','activity']);
const ordered = Object.freeze(['entries','treatments','devicestatus','profile','food']);
const serviceRoles = Object.freeze(['api','realtime','evaluator','tenant-admin']);
const { A, B, tenantCount, tenantIds, tenantAlias } = require('./demo-tenants');
const subject = '000000000000000000000001';
function quote(name) {
  if (typeof name !== 'string' || !/^[a-z][a-z0-9_]{0,62}$/.test(name) || name.startsWith('pg_')) throw new TypeError('Explicit deployment SQL identifier required');
  return '"' + name + '"';
}
// The native lifecycle selection of this deployment, as core's roles build it.
function nativeSelection() {
  return require('../../lib/server/serve/deployment-settings').nativeSelection();
}
// PostgreSQL logins: one per group role this deployment runs, named here and nowhere else. Core's baseline
// (migrations/postgres/0001_tenancy.sql, 0008_grants.sql) creates the NOLOGIN group roles nightscout_<kind> and
// every grant; provisioning creates these logins and grants each its one group (bootstrap.js ensureDatabase).
// Every connection secret of a process carries that process's login (render.js).
const LOGINS = Object.freeze({
  api: 'ns_api', realtime: 'ns_realtime', evaluator: 'ns_evaluator', tenant_admin: 'ns_tenant_admin', admin: 'ns_admin',
  ui: 'ns_ui', operator: 'ns_operator',
  // Seeded separately: vcpool.js, migration.js, seal.js.
  vcpool: 'ns_vcpool', migration: 'ns_migration', seal_operator: 'ns_seal_operator', seal_owner: 'ns_seal_owner'
});
// The logins every deployment has (credentials.js seeds one password each).
const BASE_LOGINS = Object.freeze(['api', 'realtime', 'evaluator', 'tenant_admin', 'admin', 'ui', 'operator']);
const group = kind => { if (!Object.hasOwn(LOGINS, kind)) throw new TypeError('Unknown login ' + kind); return 'nightscout_' + kind; };
// Vault names: the Transit mount is core's; one policy per token.
const MOUNT = require('../../lib/server/serve/deployment-settings').MOUNT;
const policy = name => 'nightscout_' + name;
// A login's connection URL; the database address is the deployment's, never a credential.
function loginURL (kind, password, { host = 'postgres', port = 5432, database = 'nightscout_compose_test' } = {}) {
  const url = new URL('postgres://' + host + ':' + port + '/' + encodeURIComponent(database));
  url.username = LOGINS[kind]; url.password = password;
  if (!url.username || !url.password) throw Object.assign(new Error('SEEDED_CREDENTIAL_MISSING'), { code: 'SEEDED_CREDENTIAL_MISSING' });
  return url.toString();
}
module.exports={A,B,subject,tenantCount,tenantIds,tenantAlias,clinical,ordered,serviceRoles,quote,nativeSelection,LOGINS,BASE_LOGINS,group,MOUNT,policy,loginURL};
