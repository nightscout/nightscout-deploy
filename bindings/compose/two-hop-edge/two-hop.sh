#!/usr/bin/env bash
# Two-hop edge lab: real multitenant roles behind two chained lookups. See README.md.
#
#   two-hop.sh run   <core commit, 40 hex>   setup, up, prime, lab hops, probe, verdict (the one command)
#   two-hop.sh setup <core commit>           overlay core worktree, prepare, build the app image
#   two-hop.sh up    <core commit>           binding roles, the two synthetic tenants, the TLS and lookup hops
#   two-hop.sh probe <core commit> [label]   the client matrix; writes <out>/<label>/results.json and verdict.txt
#   two-hop.sh down  <core commit>           stop the lab hops and the binding (volumes kept)
#   two-hop.sh clean <core commit> [images]  remove containers, volumes, private state and the overlay worktree (and images)
#
# Environment (defaults): TWO_HOP_CORE_REPO (the official core clone), TWO_HOP_HOME (private state, credentials:
# scratch/two-hop-lab-20261217), TWO_HOP_OUT (evidence, no credentials: artifacts/two-hop-lab-20261217/runs),
# TWO_HOP_PORT (18617, the binding's loopback publication), TWO_HOP_EXPECT (ruling: the verdict compares every row
# with the 2026-12-17 origin ruling; pile: with the pile's check, which since core 5dc07f3e6 is the same rows), TWO_HOP_EDGE_TRUST (lookup:
# the binding edge's NS_EDGE_TRUSTED_PEERS is hop 2's address, so the forwarded routes deliver X-Forwarded-Host/Proto
# to the roles; none: no trusted peer, the edge clears them, the first run's edge; edge-subnet: a red control that
# trusts every peer on the edge network, the probe's direct client included), TWO_HOP_ROLE_TRUST (backend: the
# roles' TRUST_PROXY is the pinned backend subnet, where nginx and socket-edge sit, prepare.js's own value; none: the
# red control, roles started with TRUST_PROXY=false so the edge's forwarded headers come from an untrusted peer),
# TWO_HOP_BACKEND_SUBNET and TWO_HOP_EDGE_SUBNET (10.217.17.0/24, 10.217.18.0/24: pinned /24s so hop 2 has a fixed address, .250 of the edge
# subnet). The trust and subnets are prepared once per core commit: `clean` before changing them.
set -euo pipefail
W=/mnt/data/nightscout-workspace
LAB=$(cd "$(dirname "$0")" && pwd)
DEPLOY=$(cd "$LAB/../../.." && pwd)
TWO_HOP_CORE_REPO=${TWO_HOP_CORE_REPO:-/home/bewest/src/rag-nightscout-ecosystem-alignment/externals/cgm-remote-monitor-official}
TWO_HOP_HOME=${TWO_HOP_HOME:-$W/scratch/two-hop-lab-20261217}
TWO_HOP_OUT=${TWO_HOP_OUT:-$W/artifacts/two-hop-lab-20261217/runs}
TWO_HOP_PORT=${TWO_HOP_PORT:-18617}
TWO_HOP_EXPECT=${TWO_HOP_EXPECT:-ruling}
TWO_HOP_EDGE_TRUST=${TWO_HOP_EDGE_TRUST:-lookup}
TWO_HOP_ROLE_TRUST=${TWO_HOP_ROLE_TRUST:-backend}
case "$TWO_HOP_ROLE_TRUST" in backend) role_trust= ;; none) role_trust=false ;; *) echo "TWO_HOP_ROLE_TRUST must be backend or none" >&2; exit 64 ;; esac
TWO_HOP_BACKEND_SUBNET=${TWO_HOP_BACKEND_SUBNET:-10.217.17.0/24}
TWO_HOP_EDGE_SUBNET=${TWO_HOP_EDGE_SUBNET:-10.217.18.0/24}
[[ "$TWO_HOP_EDGE_SUBNET" =~ ^([0-9]+\.[0-9]+\.[0-9]+)\.0/24$ ]] || { echo "TWO_HOP_EDGE_SUBNET must be a /24" >&2; exit 64; }
lookup_ip=${BASH_REMATCH[1]}.250
case "$TWO_HOP_EDGE_TRUST" in lookup) edge_peers=$lookup_ip ;; none) edge_peers= ;; edge-subnet) edge_peers=$TWO_HOP_EDGE_SUBNET ;;
  *) echo "TWO_HOP_EDGE_TRUST must be lookup, none or edge-subnet" >&2; exit 64 ;; esac
NGINX_IMAGE=nginx@sha256:65645c7bb6a0661892a8b03b89d0743208a18dd2f3f17a54ef4b76fb8e2f2a10   # the binding's edge image

cmd=${1:?command}; commit=${2:?core commit}
[[ "$commit" =~ ^[a-f0-9]{40}$ ]] || { echo "exact core commit (40 hex) required" >&2; exit 64; }
sha=${commit:0:9}; deploy=$(git -C "$DEPLOY" rev-parse HEAD)
tree=$TWO_HOP_HOME/$sha; state=$tree/state; overlay=$W/worktrees/cgm-remote-monitor/two-hop-$sha; mt=$overlay/deploy/multitenant
project=twohop-$sha; lab=twohop-$sha-lab; app=two-hop-demo:$sha-${deploy:0:7}; edge_net=${project}_edge
log() { echo "[two-hop $(date -u +%T)] $*" >&2; }
binding() { (cd "$mt" && ./demo.sh "$@"); }
compose() { docker compose --project-name "$project" --env-file "$mt/.env" -f "$mt/compose.yaml" -f "$state/compose.replicas.yaml" -f "$state/compose.writer.yaml" "$@"; }
labcompose() { TWO_HOP_EDGE_NETWORK=$edge_net TWO_HOP_STATE=$tree/lab TWO_HOP_NGINX_IMAGE=$NGINX_IMAGE TWO_HOP_LOOKUP_ADDRESS=$lookup_ip \
  docker compose --project-name "$lab" -f "$LAB/compose.lab.yaml" "$@"; }

setup() {
  mkdir -p "$tree"
  [ -d "$overlay" ] || "$DEPLOY/tools/compose-overlay.sh" "$TWO_HOP_CORE_REPO" "$overlay" "$commit" >/dev/null
  [ "$(git -C "$overlay" rev-parse HEAD)" = "$commit" ] || { echo "overlay $overlay is not at $commit" >&2; exit 1; }
  if [ ! -f "$mt/.env" ]; then
    (cd "$mt" && NS_EDGE_TRUSTED_PEERS="$edge_peers" ${role_trust:+env NS_TRUST_PROXY=$role_trust} node prepare.js --port "$TWO_HOP_PORT" --project "$project" --state "$state" \
      --backend-subnet "$TWO_HOP_BACKEND_SUBNET" --edge-subnet "$TWO_HOP_EDGE_SUBNET" >/dev/null && echo "NS_DEMO_IMAGE=$app" >> .env)
    echo "$TWO_HOP_EDGE_TRUST $edge_peers $TWO_HOP_ROLE_TRUST" > "$tree/edge-trust"
  fi
  [ "$(cat "$tree/edge-trust")" = "$TWO_HOP_EDGE_TRUST $edge_peers $TWO_HOP_ROLE_TRUST" ] || { echo "prepared with edge trust '$(cat "$tree/edge-trust")'; clean first" >&2; exit 1; }
  grep -qF "geo \$edge_trusted_peer { default 0;${edge_peers:+ $edge_peers 1;} }" "$state/edge/nginx.conf" || { echo "edge configuration does not carry the selected trust" >&2; exit 1; }
  if ! docker image inspect "$app" >/dev/null 2>&1; then
    log "building $app"
    binding build > "$tree/build.log" 2>&1 || { tail -20 "$tree/build.log" >&2; exit 1; }
  fi
  # The TLS hop's certificate: a lab CA (self-signed) and one leaf for the public names.
  if [ ! -f "$tree/lab/tls/edge.crt" ]; then
    mkdir -p "$tree/lab/tls"; local t=$tree/lab/tls
    openssl req -x509 -newkey rsa:2048 -nodes -days 7 -subj "/CN=two-hop lab CA" -keyout "$t/ca.key" -out "$t/ca.crt" 2>/dev/null
    openssl req -newkey rsa:2048 -nodes -subj "/CN=one.example.test" -keyout "$t/edge.key" -out "$t/edge.csr" 2>/dev/null
    printf 'subjectAltName=DNS:one.example.test,DNS:two.example.test,DNS:unknown.example.test\nextendedKeyUsage=serverAuth\n' > "$t/ext"
    openssl x509 -req -in "$t/edge.csr" -CA "$t/ca.crt" -CAkey "$t/ca.key" -CAcreateserial -days 7 -extfile "$t/ext" -out "$t/edge.crt" 2>/dev/null
    chmod 644 "$t"/*.crt "$t/edge.key"
  fi
  grep -qE "^NS_TRUST_PROXY=${role_trust:-$TWO_HOP_BACKEND_SUBNET}\$" "$mt/.env" || { echo "prepared roles' TRUST_PROXY is not the selected one" >&2; exit 1; }
  log "setup done: core $commit, deploy $deploy, image $app, edge trust $TWO_HOP_EDGE_TRUST (${edge_peers:-no peer})"
}

up() {
  binding up > "$tree/up.log" 2>&1 || { tail -30 "$tree/up.log" >&2; exit 1; }
  # Two synthetic tenants. Hop 2 maps each public name to an internal name (lab/hosts.map). Tenant one is behind an
  # operator's lookup chain: it registers only its internal name, as internalHost (it selects, it is never a login origin). Tenant two is a direct deployment: it registers only
  # its public name, so its internal name (t-0002.internal) resolves nowhere.
  if [ ! -s "$state/primer/tenants.json" ]; then
    local ids; ids=$(cd "$mt" && node -e 'console.log(JSON.stringify(require("./demo-tenants").tenantIds(2)))')
    jq --argjson ids "$ids" '. + {seed: [{id: $ids[0], internalHost: "t-0001.internal", issueRootSecret: true},
      {id: $ids[1], hosts: ["two.example.test"], issueRootSecret: true}]}' "$state/primer/config.json" > "$state/primer/lab-config.json"
    compose --profile ops run --rm --no-deps -e NS_PRIMER_CONFIG=/run/ns-primer/lab-config.json primer node deploy/multitenant/prime.js provision > "$tree/provision.json"
    log "provisioned: $(cat "$tree/provision.json")"
  fi
  mkdir -p "$tree/lab"
  printf 'one.example.test t-0001.internal;\ntwo.example.test t-0002.internal;\n' > "$tree/lab/hosts.map"
  sed "s/__EDGE__/$project-nginx-1/g" "$LAB/nginx-lookup.conf" > "$tree/lab/nginx-lookup.conf"
  cp "$LAB/nginx-tls.conf" "$tree/lab/nginx-tls.conf"
  labcompose up -d --force-recreate >/dev/null 2>&1
  # Ready when both TLS listeners answer any HTTP status through both hops.
  docker run --rm --network "$edge_net" --entrypoint node "$app" -e "
    const https=require('node:https');const hit=p=>new Promise(r=>https.get({host:'$lab-tls-1',port:p,path:'/',servername:'one.example.test',headers:{host:'one.example.test'},rejectUnauthorized:false},s=>{s.resume();r(s.statusCode)}).on('error',()=>r(0)));
    (async()=>{for(let i=0;i<60;i++){if((await hit(8443))&&(await hit(8444))&&(await hit(8445))&&(await hit(8446)))return;await new Promise(r=>setTimeout(r,1000));}process.exit(1)})()" \
    || { echo "lab hops did not answer" >&2; exit 1; }
  log "lab hops up: $lab-tls-1 (8443 rewrite, 8444 keep, 8445 rewrite+forwarded, 8446 keep+forwarded) -> $lab-lookup-1 -> $project-nginx-1"
}

probe() {
  local label=${1:-$(date -u +%Y%m%dT%H%M%SZ)} out; out=$TWO_HOP_OUT/$sha/$label
  test ! -e "$out" || { echo "exists: $out" >&2; exit 1; }
  mkdir -p "$out"
  jq -n --arg core "$commit" --arg deploy "$deploy" --arg app "$(docker image inspect --format '{{.Id}}' "$app")" --arg expect "$TWO_HOP_EXPECT" \
    --arg node "$(docker run --rm --entrypoint node "$app" --version)" --arg trust "$TWO_HOP_EDGE_TRUST" --arg peers "$edge_peers" --arg roles "$TWO_HOP_ROLE_TRUST" \
    '{roleTrust:$roles, core:$core, deploy:$deploy, appImage:$app, node:$node, expect:$expect, edgeTrust:$trust, edgeTrustedPeers:$peers}' > "$out/run.json"
  local since rc=0; since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  docker run --rm --network "$edge_net" --user "$(id -u):$(id -g)" -v "$LAB:/lab:ro" -v "$state/primer/tenants.json:/run/roster.json:ro" \
    -v "$tree/lab/tls/ca.crt:/run/ca.crt:ro" -v "$out:/out" -e TWO_HOP_EXPECT="$TWO_HOP_EXPECT" -e TWO_HOP_EDGE_TRUST="$TWO_HOP_EDGE_TRUST" \
    -e TWO_HOP_TLS="$lab-tls-1" -e TWO_HOP_EDGE="$project-nginx-1" --entrypoint node "$app" /lab/probe.js /run/roster.json /run/ca.crt /out \
    > "$out/probe.log" 2>&1 || rc=$?
  # Hop logs carry host, path (no query: tokens and sids stay out) and status only.
  docker logs --since "$since" "$lab-tls-1" > "$out/hop1-tls.log" 2>&1 || true
  docker logs --since "$since" "$lab-lookup-1" > "$out/hop2-lookup.log" 2>&1 || true
  # Realtime's refusal codes: it logs handshake refusals and server disconnects once a minute (fixed vocabulary, no
  # tenant or credential), so wait for one more flush.
  sleep 61
  docker logs --since "$since" "$project-realtime-1" 2>&1 | grep -E 'realtime handshake refusals|realtime server disconnects' > "$out/realtime-refusals.txt" || true
  # What api and realtime do with X-Forwarded-Host sent to them directly, past the edge: a diagnostic, not a route.
  docker run --rm --network "${project}_backend" --user "$(id -u):$(id -g)" -v "$LAB:/lab:ro" -v "$state/primer/tenants.json:/run/roster.json:ro" \
    -v "$out:/out" --entrypoint node "$app" /lab/forwarded.js /run/roster.json /out/forwarded.json > "$out/forwarded.txt" 2>&1 || true
  cat "$out/verdict.txt" 2>/dev/null || { tail -20 "$out/probe.log" >&2; exit 1; }
  log "evidence: $out"
  return "$rc"   # 0 GREEN, 1 RED under TWO_HOP_EXPECT, 2 the probe failed
}

case "$cmd" in
  setup) setup ;;
  up) up ;;
  probe) probe "${3:-}" ;;
  run) setup; up; probe "${3:-}" ;;
  down) labcompose down >/dev/null 2>&1 || true; compose --profile ops stop >/dev/null 2>&1 || true ;;
  clean)
    labcompose down -v --remove-orphans >/dev/null 2>&1 || true
    [ ! -f "$mt/.env" ] || compose --profile ops down -v --remove-orphans >/dev/null 2>&1 || true
    [ ! -d "$overlay" ] || git -C "$TWO_HOP_CORE_REPO" worktree remove --force "$overlay"
    rm -rf "$tree"
    [ "${3:-}" != images ] || docker image rm "$app" >/dev/null 2>&1 || true
    log "cleaned $sha (evidence kept in $TWO_HOP_OUT/$sha)"
    ;;
  *) echo "unknown command $cmd" >&2; exit 64 ;;
esac
