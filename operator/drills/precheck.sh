#!/usr/bin/env bash
# Read-only check before a tenant-local restore is started. It lets an operator see the blocking
# conditions without starting anything. The restore drains in-flight transactions itself (decision
# restore-suspend-drain-replace). Role health is not checked: a restore waits on no serving role (core C6(5)).
#   precheck.sh <tenant-uuid>
# Exit 0: no blocking condition was read. Exit 1: do not start the restore; see the reasons.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tenant=${1:?tenant uuid}
[[ "$tenant" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || { echo 'PRECHECK_USAGE' >&2; exit 64; }
sql() { "$here/stack.sh" compose exec -T postgres psql -U postgres -d nightscout_compose_test -X -A -t -v ON_ERROR_STOP=1 -c "$1"; }
phase=$(sql "SELECT phase FROM nightscout.tenant_lifecycle_windows WHERE tenant_id='$tenant'")
registry=$(sql "SELECT state FROM nightscout.tenant_registry WHERE tenant_id='$tenant'")
# Restore authority is per deployment and operator role (core C6(5)): only an inactive row, a revocation, blocks.
revoked=$(sql "SELECT count(*) FROM nightscout.tenant_lifecycle_restore_authority WHERE tenant_id='$tenant' AND NOT active")
reasons=()
[ "$registry" = active ] || reasons+=("TENANT_NOT_ACTIVE_IN_REGISTRY")
[ "$phase" = active ] || reasons+=("TENANT_WINDOW_NOT_ACTIVE")
[ "$revoked" = 0 ] || reasons+=("RESTORE_AUTHORITY_REVOKED")
printf '{"step":"precheck","phase":"%s","restoreAuthorityRevoked":%s,"start":%s,"reasons":[%s]}\n' \
  "$phase" "${revoked:-null}" "$([ ${#reasons[@]} -eq 0 ] && echo true || echo false)" \
  "$(printf '"%s",' "${reasons[@]}" | sed 's/,$//; s/^""$//')"
[ ${#reasons[@]} -eq 0 ]
