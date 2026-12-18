'use strict';
// The serving configurations core builds for this deployment's roles (core deployment-settings.js). Grants are core's
// baseline (migrations/postgres/0008_grants.sql), so nothing here composes or checks SQL.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const plan = require('./config');
function generated() {
  const settings=require('../../lib/server/serve/deployment-settings');
  // Roles that resolve tenants from requests need the edge peer list (decision deployment-ingress-peer-list-trust);
  // compose.yaml passes NS_TRUST_PROXY as TRUST_PROXY.
  const env={NS_VAULT_ADDR:'https://vault:8200',NS_PROVISIONER_PG:'synthetic',TRUST_PROXY:'10.0.0.0/8'};
  const configs=Object.fromEntries(plan.serviceRoles.map(role=>[role,settings.configuration(role,env)]));
  return {configs,admin:settings.configuration('admin',env)};
}

test('maintained capture and typed completed delivery replace the retired feed roles and configuration',()=>{
  const {configs,admin}=generated(),evaluator=configs.evaluator,realtime=configs.realtime;
  assert.equal(realtime.completedOutput.consumer,evaluator.consumer);
  for(const role of ['evaluator','realtime']){
    const config=configs[role];
    for(const key of ['changeFeed','recoveryIntervalMs','settingsRefreshMs'])assert.equal(Object.hasOwn(config,key),false,role+': '+key);
    assert.equal(Object.hasOwn(config.postgres,'namespaces'),false,role+': one schema');
  }
  assert.equal(Object.hasOwn(realtime,'pageSize'),false);assert.equal(Object.hasOwn(realtime,'socketOrderDomains'),false);
  const typed=admin.provisioning.checkpoints.find(row=>row.consumer===evaluator.consumer+'-completed');
  assert.deepEqual(Object.keys(typed).sort(),['consumer','digest']);
});

test('maintained startup bounds and durable clinical pending bounds have no synthetic heartbeat',()=>{
  const {configs}=generated(),evaluator=configs.evaluator,realtime=configs.realtime;
  const bounds=evaluator.pgstream.bounds;
  assert.deepEqual(Object.keys(bounds).sort(),['pendingMs','recoveryMs','stepMs']);
  assert(bounds.stepMs>0&&bounds.recoveryMs>=bounds.stepMs&&bounds.pendingMs>0);
  assert.equal(evaluator.timeIntervalMs,60000);
  assert.equal(Object.hasOwn(realtime,'pgstream'),false,'one evaluator-owned input capture');
  assert.equal(Object.hasOwn(realtime,'recoveryIntervalMs'),false,'realtime drains addressed durable work');
});
