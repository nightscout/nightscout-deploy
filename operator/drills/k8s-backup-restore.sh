#!/usr/bin/env bash
# Kubernetes cold backup and restore drill: one running deployment of the Kubernetes binding is censused, stopped,
# backed up with bindings/kubernetes/scripts/cold-backup.js, deleted, restored into the same namespace, started
# again and censused; the two censuses are compared and every step is timed. It runs against any cluster the
# binding runs on (kind with a CSI snapshot driver, or a provider such as DigitalOcean with `do-block-storage`).
#
#   NS_KUBE_CONTEXT=<ctx> k8s-backup-restore.sh <binding-inputs.json> <new-absolute-work-directory> <snapshot-class> \
#     --accept-loss-since-backup
#
# <binding-inputs.json>: the deployment's inputs to ns.new(), with storage {mode: 'existing-claim', claims:
# {postgres, vault, provisionState}} (cold-backup.js's contract). The work directory receives the backup (as
# sensitive as the deployment: Secrets), the censuses, timings.json and report.txt; the drill refuses an existing one.
#
# What it destroys: the namespace named in the inputs, after the backup reports success. Everything written to the
# deployment after the backup is lost, as in a real whole-deployment recovery; the flag says that was accepted.
# It does not take the deployment's users into account: tell them first (operator/runbooks/README.md).
#
# Census: row count of every table in schema nightscout, registry rows by state, the database size, and PGDATA and
# pg_wal bytes (sampled: before the backup, after the restored PostgreSQL starts, and after every role is ready;
# the C5(6) restore-peak input is the largest sample, not a continuous peak). After the restore it reads the whole of
# PGDATA once (a provider volume made from a snapshot loads its blocks on first read; the time is reported).
set -euo pipefail
umask 077
usage() { echo "usage: NS_KUBE_CONTEXT=<ctx> $0 <binding-inputs.json> <new-absolute-work-directory> <snapshot-class> --accept-loss-since-backup" >&2; exit 64; }
[ $# -eq 4 ] && [ "$4" = --accept-loss-since-backup ] || usage
inputs=$(cd "$(dirname "$1")" && pwd)/$(basename "$1"); work=$2; class=$3
: "${NS_KUBE_CONTEXT:?Supply an explicit NS_KUBE_CONTEXT}"
case "$work" in /*) ;; *) echo 'REFUSED: work directory must be absolute' >&2; exit 64;; esac
[ -e "$work" ] && { echo "REFUSED: $work exists" >&2; exit 65; }
here=$(cd "$(dirname "$0")" && pwd); root=$(cd "$here/../.." && pwd)
cold=$root/bindings/kubernetes/scripts/cold-backup.js
field() { node -e 'const v=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(String(process.argv[2].split(".").reduce((o,k)=>o[k],v)))' "$inputs" "$1"; }
ns=$(field namespace); rid=$(field runId)
k() { kubectl --context "$NS_KUBE_CONTEXT" --request-timeout=60s "$@"; }
owner=$(k get namespace "$ns" -o jsonpath='{.metadata.labels.nightscout\.org/run-id}')
[ "$owner" = "$rid" ] || { echo 'REFUSED: namespace run ownership does not match the inputs' >&2; exit 65; }
mkdir -p "$work"; chmod 700 "$work"
now() { date +%s.%N; }
declare -A at
mark() { at[$1]=$(now); printf '%s %s\n' "$(date -u +%FT%T.%3NZ)" "$1" | tee -a "$work/timeline.txt"; }
sql() { k -n "$ns" exec -i postgres-0 -c postgres -- psql -X -q -U postgres -d nightscout_compose_test -At "$@"; }
census() {   # census <file>
  { sql <<'SQL'
SELECT format('SELECT %L || ''|'' || count(*) FROM %I.%I', 'rows:' || table_name, table_schema, table_name)
  FROM information_schema.tables WHERE table_schema = 'nightscout' AND table_type = 'BASE TABLE' ORDER BY table_name \gexec
SELECT 'registry:' || state || '|' || count(*) FROM nightscout.tenant_registry GROUP BY state ORDER BY state;
SQL
  } > "$1"
}
disk() {     # disk <label>: database size, PGDATA and pg_wal bytes
  local d; d=$(sql -c 'SHOW data_directory')
  printf '%s|database|%s\n' "$1" "$(sql -c 'SELECT pg_database_size(current_database())')" >> "$work/disk.txt"
  k -n "$ns" exec postgres-0 -c postgres -- sh -c "printf '$1|pgdata|%s\n$1|pg_wal|%s\n' \$(du -sb '$d' | cut -f1) \$(du -sb '$d/pg_wal' | cut -f1)" >> "$work/disk.txt"
}
render() {   # the binding's objects, as a kubectl List, without the Namespace and the optional lab Jobs
  local t; t=$(mktemp -d)
  printf '{"version":1,"dependencies":[],"legacyImports":true}' > "$t/jsonnetfile.json"
  printf 'local ns = import %s;\nns.new(import %s)\n' "\"$root/bindings/kubernetes/lib/ns/nightscout.libsonnet\"" "\"$inputs\"" > "$t/main.jsonnet"
  (cd "$t" && tk eval main.jsonnet) | node -e '
    const d = JSON.parse(require("fs").readFileSync(0, "utf8")), out = [];
    const walk = x => { if (x && typeof x === "object") { if (x.apiVersion && x.kind) out.push(x); else Object.values(x).forEach(walk); } };
    walk(d);
    const keep = o => o.kind !== "Namespace" && !(o.kind === "Job" && ["primer", "connector-entry"].includes(o.metadata.name));
    process.stdout.write(JSON.stringify({ apiVersion: "v1", kind: "List", items: out.filter(keep) }));' > "$work/objects.json"
  (cd "$t" && tk eval main.jsonnet) | node -e '
    const d = JSON.parse(require("fs").readFileSync(0, "utf8"));
    process.stdout.write(JSON.stringify(d.namespace));' > "$work/namespace.json"
  rm -rf "$t"
}

render
running() {  # Pods of the namespace that are neither Succeeded nor Failed, excluding those matching $1
  k -n "$ns" get pods -o jsonpath='{range .items[*]}{.metadata.name} {.status.phase}{"\n"}{end}' \
    | { grep -v -e ' Succeeded$' -e ' Failed$' -e '^$' || true; } | { grep -cv -E "${1:-^$}" || true; }
}
wait_stopped() {
  local live left keep='^$'
  [ -n "${1:-}" ] && keep='^(postgres|vault)='
  # Pods gone, and the controllers' status caught up (cold-backup.js reads status.replicas too).
  for i in $(seq 1 600); do
    live=$(running "${1:-}")
    left=$(k -n "$ns" get deployment,statefulset -o jsonpath='{range .items[*]}{.metadata.name}={.status.replicas}{"\n"}{end}' \
      | { grep -v -E "$keep" || true; } | { grep -v -e '=0$' -e '=$' -e '^$' || true; } | wc -l)
    [ "$live" = 0 ] && [ "$left" = 0 ] && return 0; sleep 1
  done
  echo "STOPPED: $live Pods, $left controllers still running after 600 s" >&2; exit 1
}
mark stop
# Writers first, so the census reads a database nothing writes to; then the stores.
for w in $(k -n "$ns" get deployment,statefulset -o name | grep -v -e '^statefulset.apps/postgres$' -e '^statefulset.apps/vault$'); do
  k -n "$ns" scale "$w" --replicas=0 >/dev/null
done
for c in $(k -n "$ns" get cronjob -o name); do k -n "$ns" patch "$c" --type=merge -p '{"spec":{"suspend":true}}' >/dev/null; done
wait_stopped '^(postgres|vault)-0 '
mark census-before
census "$work/census-before.txt"; disk before-backup
k -n "$ns" scale statefulset/postgres statefulset/vault --replicas=0 >/dev/null
wait_stopped
mark backup
NS_KUBE_CONTEXT=$NS_KUBE_CONTEXT node "$cold" backup "$inputs" "$work/backup" "$class" > "$work/backup.json"
mark delete-namespace
k delete namespace "$ns" --wait=true --timeout=900s >/dev/null
mark restore
k apply -f "$work/namespace.json" >/dev/null
NS_KUBE_CONTEXT=$NS_KUBE_CONTEXT node "$cold" restore "$work/backup" "$inputs" > "$work/restore.json"
mark apply
k apply -f "$work/objects.json" >/dev/null
k -n "$ns" wait --for=condition=complete job/provision --timeout=1800s >/dev/null
mark provision-complete
k -n "$ns" logs job/provision -c bootstrap --tail=1 > "$work/provision-bootstrap.txt" 2>&1 || true
disk after-provision
for w in $(k -n "$ns" get deployment,statefulset -o name); do k -n "$ns" rollout status "$w" --timeout=1800s >/dev/null; done
mark roles-ready
disk after-roles-ready
mark first-read
d=$(sql -c 'SHOW data_directory')
k -n "$ns" exec postgres-0 -c postgres -- sh -c "tar -cf - '$d' 2>/dev/null | wc -c" > "$work/first-read-bytes.txt"
mark census-after
census "$work/census-after.txt"
mark done

node - "$work" <<'NODE'
const fs = require('fs'), path = require('path'), dir = process.argv[2];
const lines = f => fs.readFileSync(path.join(dir, f), 'utf8').trim().split('\n');
const at = Object.fromEntries(lines('timeline.txt').map(l => { const [t, s] = l.split(' '); return [s, Date.parse(t) / 1000]; }));
const span = (a, b) => Math.round((at[b] - at[a]) * 10) / 10;
const timings = { stopSeconds: span('stop', 'backup'), backupSeconds: span('backup', 'delete-namespace'),
  deleteNamespaceSeconds: span('delete-namespace', 'restore'), restoreSeconds: span('restore', 'apply'),
  provisionSeconds: span('apply', 'provision-complete'), rolesReadySeconds: span('provision-complete', 'roles-ready'),
  restoreToReadySeconds: span('restore', 'roles-ready'), firstReadSeconds: span('first-read', 'census-after'),
  firstReadBytes: Number(lines('first-read-bytes.txt')[0]) };
const map = f => new Map(lines(f).map(l => l.split('|')));
const before = map('census-before.txt'), after = map('census-after.txt');
const differ = [...new Set([...before.keys(), ...after.keys()])].filter(key => before.get(key) !== after.get(key))
  .map(key => key + ' ' + (before.get(key) ?? '-') + ' -> ' + (after.get(key) ?? '-'));
const disk = lines('disk.txt').map(l => l.split('|'));
const peak = Math.max(...disk.filter(r => r[1] === 'pgdata').map(r => Number(r[2])));
const report = { timings, census: { entries: before.size, identical: differ.length === 0, differ },
  disk: Object.fromEntries(disk.map(([w, what, bytes]) => [w + ' ' + what, Number(bytes)])), pgdataPeakSampledBytes: peak,
  provision: lines('provision-bootstrap.txt')[0] };
fs.writeFileSync(path.join(dir, 'timings.json'), JSON.stringify(report, null, 2) + '\n');
process.stdout.write(JSON.stringify(report, null, 2) + '\n');
NODE
