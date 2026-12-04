'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const workers=require('./realtime-workers');
test('static realtime shape uses exactly K ordinals and refuses retired independent shard counts',()=>{
  assert.equal(workers.selection({}),null);
  for(const raw of ['0','1025','2x','',2])assert.throws(()=>workers.selection({NS_REALTIME_WORKERS:raw}));
  assert.throws(()=>workers.selection({NS_REALTIME_WORKERS:'2',NS_REALTIME_SHARDS:'16'}),/retired/);
  const shape=workers.initial(workers.selection({NS_REALTIME_WORKERS:'3'}));
  assert.equal(shape.rule,'sha256-range-v1');
  assert.deepEqual(shape.realtime.map(row=>[row.service,row.ordinal]),[['realtime',0],['realtime-2',1],['realtime-3',2]]);
});
test('every realtime ordinal, idle ones included, gets its index and count as environment settings and a private address',()=>{
  const text=workers.compose({workers:3},'compose.yaml',['api']);
  for(const row of workers.initial({workers:3}).realtime){
    assert(text.includes(row.socketPath));assert(text.includes('NS_SLICE_ORDINAL: "'+row.ordinal+'"'));
  }
  assert(text.includes('NS_REALTIME_SLICE_PEERS'));

});
test('ordinary static rendering binds the canonical edge and stable restart identities without a placement mount',()=>{
  const text=workers.compose({workers:2},'compose.yaml',['api','api-2']);
  for(const service of ['realtime','realtime-2','socket-edge'])assert.match(text,new RegExp('  '+service+':'));
  assert.doesNotMatch(text,/restart:/,'workers inherit the role restart policy');
  assert.match(text,/--socket, \/run\/ns-ipc\/realtime-2.sock/);
  assert.match(text,/NS_REALTIME_STATIC_COUNT: "2"/);
  assert.match(text,/NS_REALTIME_STATIC_ROUTE_MAP/);
  assert.doesNotMatch(text,/NS_REALTIME_SHARDS|MULTITENANT_REALTIME_PLACEMENT|run\/ns-placement/);
});
test('socket-edge routes each slice to exactly the one container that owns it (L-RTK6 misroute)',()=>{
  // The names a container answers to on the backend network: its service name,
  // its hostname and its network aliases (writer-driven.js sets the last two).
  const k=6, shape=workers.initial({workers:k});
  const overlay=JSON.parse(require('./writer-driven').compose(1,null,{workers:k})).services;
  const names=service=>new Set([service,overlay[service]?.hostname,...(overlay[service]?.networks?.backend?.aliases||[])].filter(Boolean));
  const routes=JSON.parse(JSON.parse(/NS_REALTIME_STATIC_ROUTE_MAP: (.*)/.exec(workers.compose({workers:k},'compose.yaml'))[1]));
  assert.equal(routes.upstreams.length,k);
  for(const [index,origin] of routes.upstreams.entries()){
    const host=new URL(origin).hostname;
    const answering=workers.services({workers:k}).filter(service=>service!=='socket-edge'&&names(service).has(host));
    assert.deepEqual(answering,[shape.realtime[index].service],'upstream '+index+' ('+host+') must resolve to slice '+index+' only');
  }
});

// Realtime K follows the input (C5(6), 2026-12-04): any K core's slice function takes, nothing above it.
test('realtime K above the old bound selects; only core\'s slice limit refuses',()=>{
  const {MAX_MEMBERS}=require('../../lib/pool-membership/slice');
  for(const k of [9,64,MAX_MEMBERS])assert.equal(workers.selection({NS_REALTIME_WORKERS:String(k)}).workers,k);
  assert.throws(()=>workers.selection({NS_REALTIME_WORKERS:String(MAX_MEMBERS+1)}));
});
