#!/usr/bin/env bash
# Files without tests of their own still have to parse, and Python must not use names that do not exist.
# Covers what CI cannot run: smoke-*.sh, install scripts, services/ops/backup.
set -euo pipefail
cd "$(dirname "$0")/../.."
bad=0
while IFS= read -r f; do bash -n "$f" || bad=1; done < <(git ls-files '*.sh')
while IFS= read -r f; do node --check "$f" || bad=1; done < <(git ls-files '*.js' '*.cjs' ':!services/*-ui/src/**')
# E9 syntax · F63/F7 broken statements · F82 undefined names
git ls-files -z '*.py' | xargs -0 python3 -m ruff check --quiet --no-cache --isolated --select E9,F63,F7,F82 || bad=1
[[ "$bad" == 0 ]] || { echo "FAIL: syntax" >&2; exit 1; }
echo "check-syntax: PASS"
