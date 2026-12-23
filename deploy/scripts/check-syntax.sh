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
# With pipefail, "cmd | grep -q x" fails now and then: grep stops at the first match and cmd dies writing the rest.
# Use  grep -q x <<<"$(cmd)"  and  | sed -n 1p  (reads to the end) instead of  | head -1.
python3 - <<'PY' || bad=1
import re, subprocess, sys
EARLY = re.compile(r"""(?<!\|)\|(?!\|)\s*(?:\\\n\s*)?(?:[ef]?grep(?:\s+-\S+)*?\s+(?:-[a-zA-Z]*[qm]\w*|--quiet)\b|head\b)""")
found = False
for f in subprocess.check_output(["git", "ls-files", "*.sh"], text=True).split():
    if f.endswith("/check-syntax.sh"):  # the pattern and its explanation
        continue
    text = re.sub(r"(?m)^\s*#.*$", "", open(f).read())
    if "pipefail" in text:
        for m in EARLY.finditer(text):
            found = True
            print(f"{f}:{text.count(chr(10), 0, m.start()) + 1}: pipe into {m[0].lstrip('| ')}", file=sys.stderr)
sys.exit(found)
PY
[[ "$bad" == 0 ]] || { echo "FAIL: check-syntax" >&2; exit 1; }
echo "check-syntax: PASS"
