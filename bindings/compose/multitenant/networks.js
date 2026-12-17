'use strict';
// Explicit preparation only; this validates address syntax, not host availability.
const fail=()=>Object.assign(new Error('COMPOSE_NETWORK_INVALID'),{code:'COMPOSE_NETWORK_INVALID'});
function range(cidr){
 if(typeof cidr!=='string'||!/^((?:0|[1-9][0-9]{0,2})\.){3}(?:0|[1-9][0-9]{0,2})\/(?:[89]|[12][0-9]|30)$/.test(cidr))throw fail();
 const [ip,raw]=cidr.split('/'),bytes=ip.split('.').map(Number),prefix=Number(raw);if(bytes.some(x=>x>255))throw fail();
 const first=bytes.reduce((a,b)=>a*256+b,0),size=2**(32-prefix),last=first+size-1;
 if(first%size!==0||![[167772160,184549375],[2886729728,2887778303],[3232235520,3232301055]].some(([a,b])=>first>=a&&last<=b))throw fail();
 return{cidr,first,last,addresses:size};
}
function select(backend,edge){if(backend===undefined&&edge===undefined)return null;if(backend===undefined||edge===undefined)throw fail();const b=range(backend),e=range(edge);if(b.first<=e.last&&e.first<=b.last)throw fail();return{backend:b,edge:e};}
function render(selected){if(!selected)return '';return '\nnetworks:\n'+['backend','edge'].map(key=>'  '+key+':\n    ipam:\n      config:\n        - subnet: '+selected[key].cidr+'\n').join('');}
// The roles' TRUST_PROXY (decision deployment-ingress-peer-list-trust): what connects to a role is nginx and the
// socket edge, both on the backend network. A pinned backend subnet is that list; unpinned, the backend network is
// internal (only this project's containers join it) and Docker draws it from the private ranges, so the list is those
// ranges. NS_TRUST_PROXY (a comma list of addresses or CIDRs, or false) overrides either. TRUST_PROXY is a separate set
// from the edge's NS_EDGE_TRUSTED_PEERS (the peers in front of the edge).
const net=require('node:net');
const PRIVATE_RANGES='10.0.0.0/8,172.16.0.0/12,192.168.0.0/16';
function trustProxy(selected,source=process.env){
 const raw=source.NS_TRUST_PROXY;
 if(raw!==undefined){
  if(typeof raw!=='string'||raw.trim()==='')throw fail();
  if(raw.trim()==='false')return 'false';
  const entries=raw.split(',').map(x=>x.trim());
  for(const entry of entries){const [address,prefix,extra]=entry.split('/'),family=net.isIP(address);
   if(!family||extra!==undefined||(prefix!==undefined&&(!/^(?:0|[1-9][0-9]{0,2})$/.test(prefix)||Number(prefix)>(family===4?32:128))))throw fail();}
  return entries.join(',');
 }
 return selected?selected.backend.cidr:PRIVATE_RANGES;
}
module.exports={range,select,render,trustProxy,PRIVATE_RANGES};
