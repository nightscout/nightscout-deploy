#!/usr/bin/env node
'use strict';
const { create } = require('./route-edge');
const env = process.env;
const need = name => { if (!env[name]) { console.error(name + ' is required'); process.exit(2); } return env[name]; };
const edge = create({
  controllerUrl: need('NS_ROUTE_EDGE_CONTROLLER_URL'),          // .../v1/migration/routes on the admin internal listener
  multitenantUpstream: need('NS_ROUTE_EDGE_MULTITENANT_URL'),   // the multitenant api Service (or the binding's edge)
  pollMs: Number(env.NS_ROUTE_EDGE_POLL_MS || 2000),
  token: env.NS_ROUTE_EDGE_CONTROLLER_TOKEN,
  log: e => console.log(JSON.stringify({ at: new Date().toISOString(), ...e }))
});
edge.start(Number(env.NS_ROUTE_EDGE_PORT || 8080)).then(port => console.log(JSON.stringify({ event: 'listening', port })));
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => edge.stop().then(() => process.exit(0)));
