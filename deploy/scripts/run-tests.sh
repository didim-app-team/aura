#!/usr/bin/env bash
# Every test that needs no cluster. New test files are picked up by name; there is no list to maintain.
# Usage: run-tests.sh node|python|checks|rust-checks
#   node         *.selftest.js|cjs
#   python       pytest in every directory that has test_*.py
#   checks       deploy/scripts/check-*.sh that do not need cargo
#   rust-checks  the ones that do
# UI tests: `npm test` in services/admin-ui and services/chat-ui. Cluster tests are smoke-*.sh and are not run here.
# Needs: npm ci in ., services/control, services/admin-ui, services/chat-ui · pip install -r requirements.lock · ruby · docker (one check).
set -euo pipefail
cd "$(dirname "$0")/../.."
# A test that reaches for the caller's cluster must fail here, not touch it.
export KUBECONFIG=/dev/null
LOGS="$(mktemp -d)"
trap 'rm -rf "$LOGS"' EXIT
export LOGS

run_one() { # <label> <command...>
  local label="$1" log="$LOGS/${1//\//_}" start=$SECONDS rc=0
  shift
  timeout 600 "$@" >"$log" 2>&1 || rc=$?
  if [[ $rc == 0 ]]; then
    echo "ok    $label ($((SECONDS - start))s)"
  else
    # One write, so parallel failures do not interleave.
    echo "$(echo "FAIL  $label (exit $rc)"; tail -n 40 "$log" | sed 's/^/      /')"
    touch "$LOGS/.failed"
  fi
}
run_py() { cd "$1" && python3 -m pytest -q -p no:cacheprovider; }
export -f run_one run_py

parallel() { # <jobs> <snippet using $1>, items on stdin
  xargs -r -P "$1" -I{} bash -c "$2" _ {}
}

JOBS="$(nproc)"
case "${1:-}" in
  node)
    items="$(git ls-files | grep -E '\.selftest\.c?js$')"
    parallel "$JOBS" 'run_one "$1" node "$1"' <<<"$items"
    ;;
  python)
    items="$(git ls-files | grep -E '(^|/)test_[^/]*\.py$' | xargs -n1 dirname | sort -u)"
    parallel "$JOBS" 'run_one "$1" bash -c "run_py \"\$1\"" _ "$1"' <<<"$items"
    ;;
  checks | rust-checks)
    # A check that runs another check counts as calling cargo when that one does.
    cargo="$(grep -lw cargo deploy/scripts/check-*.sh)"
    cargo="$(sort -u <<<"$cargo"$'\n'"$(grep -lE "^ *bash .*($(xargs -n1 basename <<<"$cargo" | paste -sd'|'))" deploy/scripts/check-*.sh || true)" | sed '/^$/d')"
    if [[ "$1" == checks ]]; then items="$(ls deploy/scripts/check-*.sh | grep -vxF "$cargo")"; else items="$cargo"; fi
    # Some of them build with --offline.
    [[ "$1" == checks ]] || cargo fetch --locked --quiet
    # These rebuild the same archive.zip files, so they take turns.
    archive="$(xargs grep -lE 'build-[a-z-]*archive\.sh' <<<"$items" || true)"
    parallel "$JOBS" 'run_one "$1" bash "$1"' < <(grep -vxF "${archive:-none}" <<<"$items")
    [[ -z "$archive" ]] || parallel 1 'run_one "$1" bash "$1"' <<<"$archive"
    ;;
  *)
    echo "usage: $0 node|python|checks|rust-checks" >&2
    exit 2
    ;;
esac
echo "run-tests $1: $(wc -l <<<"$items") run"
[[ ! -e "$LOGS/.failed" ]] || { echo "run-tests $1: FAIL" >&2; exit 1; }
echo "run-tests $1: PASS"
