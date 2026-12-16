#!/usr/bin/env node
'use strict';
// Every application metric an alert reads exists in core: nightscout_* names in core's
// lib/metrics/index.js, nodejs_* names in the default metrics of the client library core installs.
// Other prefixes (pg_, kubelet_, container_, machine_, up) belong to exporters outside core and are
// listed, not checked. Usage: names-check.js <core-tree> [rules-file]
const fs = require('node:fs');
const path = require('node:path');

const core = process.argv[2];
const rules = process.argv[3] || path.join(__dirname, 'multitenant.rules.yml');
if (!core) { console.error('usage: names-check.js <core-tree> [rules-file]'); process.exit(64); }

const metricsSource = fs.readFileSync(path.join(core, 'lib/metrics/index.js'), 'utf8');
const coreNames = new Set([...metricsSource.matchAll(/name: '([a-z_:][a-z0-9_:]*)'/g)].map(m => m[1]));
const pkg = JSON.parse(fs.readFileSync(path.join(core, 'package.json'), 'utf8'));
const clientName = Object.keys(pkg.dependencies || {}).find(name => /prom.*client|client.*prom/.test(name));
if (!clientName) { console.error('FAIL: core package.json names no Prometheus client'); process.exit(1); }
const clientDir = path.join(core, 'node_modules', clientName, 'lib/metrics');
const defaultNames = new Set();
for (const file of fs.readdirSync(clientDir).filter(f => f.endsWith('.js'))) {
  for (const m of fs.readFileSync(path.join(clientDir, file), 'utf8').matchAll(/'(nodejs_[a-z0-9_]+|process_[a-z0-9_]+)'/g)) defaultNames.add(m[1]);
}

// Expressions only: the text after `expr:` up to the next key at the same or lower indent.
const text = fs.readFileSync(rules, 'utf8');
const exprs = [];
const lines = text.split('\n');
for (let i = 0; i < lines.length; i++) {
  const m = lines[i].match(/^(\s*)expr:\s*(.*)$/);
  if (!m) continue;
  let body = m[2] === '|' ? '' : m[2];
  for (let j = i + 1; m[2] === '|' && j < lines.length && (lines[j].trim() === '' || lines[j].search(/\S/) > m[1].length); j++) body += ' ' + lines[j];
  exprs.push(body.replace(/\{[^}]*\}/g, ' ').replace(/"[^"]*"/g, ' '));
}
const SUFFIX = /_(bucket|sum|count)$/;
const used = new Set();
for (const e of exprs) for (const m of e.matchAll(/\b((?:nightscout|nodejs|process|pg|kubelet|container|machine)_[a-z0-9_]+|up)\b/g)) used.add(m[1]);

let failed = 0;
for (const name of [...used].sort()) {
  const base = name.replace(SUFFIX, '');
  if (name.startsWith('nightscout_')) {
    const ok = coreNames.has(name) || coreNames.has(base);
    console.log((ok ? 'ok   ' : 'FAIL ') + name + (ok ? '' : ' (not in core lib/metrics/index.js)'));
    if (!ok) failed++;
  } else if (name.startsWith('nodejs_') || name.startsWith('process_')) {
    const ok = defaultNames.has(name) || defaultNames.has(base);
    console.log((ok ? 'ok   ' : 'FAIL ') + name + (ok ? '' : ' (not a default metric of ' + clientName + ')'));
    if (!ok) failed++;
  } else {
    console.log('ext  ' + name + ' (exporter outside core; not checked)');
  }
}
console.log(used.size + ' names, ' + failed + ' failures');
process.exit(failed ? 1 : 0);
