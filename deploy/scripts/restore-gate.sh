#!/usr/bin/env bash
# Refuses while a restored database waits for restore-reerase.sh (deploy/docs/backup-restore.md «개인정보»).
# Called first by the scripts that open the product.
set -euo pipefail

NS="${AURA_NS:-aura}"
fail() { echo "FAIL: $*" >&2; exit 1; }

PRIMARY="$(kubectl get cluster -n "$NS" aura-pg -o jsonpath='{.status.currentPrimary}')" || fail "restore-gate: cannot read cluster aura-pg"
[[ -n "$PRIMARY" ]] || fail "restore-gate: cluster aura-pg has no primary"
DB="$(kubectl -n "$NS" get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_NAME}' 2>/dev/null || true)"
DB="${DB:-aura}"
q() { kubectl exec -n "$NS" "$PRIMARY" -c postgres -- psql -U postgres -d "$DB" -XAtq -v ON_ERROR_STOP=1 -c "$1"; }

has="$(q "SELECT to_regclass('public.job_runs') IS NOT NULL")" || fail "restore-gate: cannot read $DB"
case "$has" in
  f) exit 0 ;; # a new installation
  t) ;;
  *) fail "restore-gate: unexpected answer from $DB" ;;
esac
n="$(q "SELECT count(*) FROM public.job_runs WHERE job = 'compliance.reerase' AND state <> 'succeeded'")" \
  || fail "restore-gate: cannot read $DB"
[[ "$n" == 0 ]] || fail "restore-gate: the restored database waits for re-erasing — run deploy/scripts/restore-reerase.sh first"
