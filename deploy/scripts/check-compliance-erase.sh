#!/usr/bin/env bash
# M4 static gate: compliance.erase Rust binary + Deployment.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DOC="$ROOT/deploy/docs/compliance-erase.md"
DESIGN="$ROOT/services/compliance/DESIGN.md"
LIB="$ROOT/services/compliance/src/lib.rs"
DEP="$ROOT/deploy/k8s/compliance-erase/deployment.yaml"
KUST="$ROOT/deploy/k8s/compliance-erase/kustomization.yaml"
ARCH="$ROOT/ARCHITECTURE.md"
ROADMAP="$ROOT/ROADMAP.md"
SETUP="$ROOT/deploy/SETUP.md"
AGENTS="$ROOT/AGENTS.md"
CONTENT_REF="$ROOT/deploy/docs/object-store-content-ref.md"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

[[ -f "$DOC" ]] || fail "missing $DOC"
[[ -f "$DESIGN" ]] || fail "missing $DESIGN"
[[ -f "$LIB" ]] || fail "missing compliance rs lib"
[[ -f "$DEP" ]] || fail "missing $DEP"
[[ -f "$KUST" ]] || fail "missing $KUST"
[[ ! -f "$ROOT/services/compliance/erase/handler.js" ]] || fail "Node erase handler must be removed"

# The database approval is the only authority, and "done" needs an empty residual list.
grep -q 'request_not_approved' "$LIB" || fail "worker must refuse unapproved requests"
! grep -q 'shred_keys' "$LIB" || fail "worker must erase originals without Transit key shred"
! grep -q 'aura-transit' "$ROOT/services/compliance/Cargo.toml" || fail "erase worker must not depend on aura-transit"
! grep -q 'encrypted_refs' "$LIB" || fail "erase report must not count encrypted_refs"
! grep -q 'encryption_keys' "$LIB" || fail "erase not_checked must not list encryption_keys"
grep -q 'DROP COLUMN IF EXISTS encrypted_refs' "$ROOT/deploy/sql/compliance_erase.sql" \
  || fail "DDL must drop encrypted_refs without rewriting existing rows"
python3 - "$ROOT/deploy/sql/compliance_erase.sql" <<'PY' || fail "CREATE TABLE must not keep encrypted_refs"
import sys
text = open(sys.argv[1]).read()
create = text.split("CREATE TABLE IF NOT EXISTS compliance_requests", 1)[1].split(");", 1)[0]
assert "encrypted_refs" not in create
assert "DROP COLUMN IF EXISTS encrypted_refs" in text
PY
! grep -q 'AURA_OPENBAO_' "$DEP" || fail "erase Deployment must not set AURA_OPENBAO_*"
grep -q '(not_erased.is_empty() && unverifiable.is_empty(), retained.is_empty())' "$LIB" || fail "verdict must come from the residual counts"
# Approval only schedules; the grace period is enforced by the database and by the worker.
! grep -Eq "control_user_secrets|DELETE FROM (memory|control)_" "$ROOT/services/control/erasures.js" || fail "control-admin must not erase"
grep -q "execute_after >= approved_at + interval '24 hours'" "$ROOT/deploy/sql/compliance_erase.sql" || fail "DDL must enforce the 24 h grace"
grep -q 'execute_after <= now()' "$LIB" || fail "worker must check the grace period"
grep -q 'serviceAccountName: aura-compliance-erase' "$DEP" || fail "worker needs its ServiceAccount"
python3 - "$ROOT/deploy/k8s/mcp-input-secrets/rbac-compliance-erase.yaml" <<'PY' || fail "worker RBAC must be delete-only"
import re, sys
assert re.findall(r"verbs: (.*)", open(sys.argv[1]).read()) == ['["delete"]']
PY
grep -q 'deploy/k8s/compliance-erase' "$ROOT/deploy/scripts/apply-ghcr-pin.sh" || fail "CD must apply the worker manifest, not only its image"
! grep -q 'accepted_stub' "$LIB" || fail "stub reply is back"
grep -q 'erasures.js' "$ROOT/services/control/Dockerfile" || fail "control-admin image must ship erasures.js"
# Counting function reads control_* and memory_* tables, so it must be the last DDL.
python3 - "$ROOT" <<'PY' || fail "DDL order"
import re, sys
root = sys.argv[1]
def files(s):
    t = open(f"{root}/deploy/scripts/{s}").read()
    return re.search(r"^ENSURE_FILES=\(\n(.*?)^\)", t, re.S | re.M).group(1).split()
mem = files("apply-memory-ddl.sh")
assert mem[-1] == "compliance_erase.sql" and "job_runs.sql" in mem
assert "control_local_auth.sql" in files("apply-control-ddl.sh")
p = open(f"{root}/deploy/scripts/apply-product.sh").read()
assert p.index("apply-control-ddl.sh") < p.index("apply-memory-ddl.sh")
PY

# The erase log is written before the first deletion, and a restore stays closed until it ran again.
python3 - "$ROOT" <<'PY' || fail "erase log / re-erase"
import re, sys
root = sys.argv[1]
read = lambda p: open(f"{root}/{p}").read()
lib = read("services/compliance/src/lib.rs")
assert lib.index("log.append(&req.record)") < lib.index("run_pass(pg, s3, ev, k8s, &req")
log = read("services/compliance/src/erase_log.rs")
assert "put_if_absent" in log and "delete" not in log.split("impl EraseLog for S3Client", 1)[1].split("pub struct Settings", 1)[0]
sql = read("deploy/sql/compliance_erase.sql")
counts = sql.split("FUNCTION compliance_erase_sessions", 1)[1].split("FUNCTION compliance_erase_subject", 1)[0]
subject = sql.split("FUNCTION compliance_erase_subject", 1)[1]
import glob
wanted = set()
for f in glob.glob(f"{root}/deploy/sql/*.sql"):
    for table, cols in re.findall(r"CREATE TABLE IF NOT EXISTS (\w+) \((.*?)\n\)", open(f).read(), re.S):
        if re.search(rf"(?:FROM|JOIN) {table}\b", counts):
            wanted |= {(table, c) for c in re.findall(r"^\s*(principal_id|owner_principal|actor|resource_id)\s", cols, re.M)}
have = {(t, c) for c, t in re.findall(r"SELECT (\w+)(?: AS who)? FROM (\w+)", subject)}
assert len(wanted) == 18 and not wanted - have, (len(wanted), wanted - have)
dep = read("deploy/k8s/compliance-erase/deployment.yaml")
assert "name: aura-erase-log" in dep
assert "erase-log.example.yaml" not in read("deploy/k8s/compliance-erase/kustomization.yaml")
for s in ("apply-product", "apply-ghcr-pin", "apply-admin-ui", "apply-local-auth", "apply-cloudflared"):
    body = read(f"deploy/scripts/{s}.sh")
    gate = body.index("restore-gate.sh")
    assert gate < body.index("kubectl apply") if "kubectl apply" in body else True, s
assert "--reerase" in read("deploy/scripts/restore-reerase.sh")
assert "hold_for_reerase(m.get" in read("services/ops/backup/aura_backup.py")
PY

# The retention reported for unchecked scopes must be the one the other components apply.
python3 - "$ROOT" <<'PY' || fail "not_checked_policy retention differs from its source"
import re, sys
root = sys.argv[1]
def days(path, pattern):
    found = re.search(pattern, open(f"{root}/{path}").read(), re.M)
    assert found, f"{pattern} not in {path}"
    return int(found.group(1))
lib = "services/compliance/src/lib.rs"
assert days(lib, r"^const BACKUP_DEFAULT_DAYS: i64 = (\d+);") == days("services/ops/backup/aura_backup.py", r"^KEEP_DAYS = (\d+)$")
assert days(lib, r"^const TRACE_RETENTION_DAYS: i64 = (\d+);") == days("services/otlp-ingester/src/store.rs", r"^pub const RETENTION_DAYS: i64 = (\d+);")
PY

grep -q 'kind: Deployment' "$DEP" || fail "deployment.yaml must be Deployment"
grep -q 'aura-compliance-erase' "$DEP" || fail "deployment name aura-compliance-erase"
grep -q 'aura.tasks.compliance.erase' "$DEP" || fail "TASK_SUBJECT"
grep -q 'aura-compliance-erase:' "$DEP" || fail "deployment image must be aura-compliance-erase"
for k in AURA_DATABASE_PASSWORD AURA_S3_ENDPOINT ACCESS_SECRET_KEY NATS_URL; do
  grep -q "$k" "$DEP" || fail "deployment needs $k"
done
grep -q 'aura.service: compliance' "$DEP" || fail "must label aura.service=compliance"
if grep -qE 'function\.yaml|mqt\.yaml|package\.yaml' "$KUST"; then
  fail "kustomization must not list Fission resources"
fi

grep -Eqi 'Non-goals' "$DOC" || fail "doc must state Non-goals"
grep -q 'aura.tasks.compliance.erase' "$DOC" || fail "doc must name task subject"
grep -Eq 'compliance-erase\.md|compliance\.erase' "$ARCH" || fail "ARCHITECTURE must link compliance-erase"
grep -Eq '\[x\].*compliance\.erase|\[x\].*erase' "$ROADMAP" || fail "ROADMAP erase checkbox must be [x]"
grep -q 'check-compliance-erase' "$SETUP" || fail "SETUP must name check-compliance-erase.sh"
grep -Eqi 'compliance\.erase|compliance-erase|services/compliance' "$AGENTS" \
  || fail "AGENTS must mention compliance erase"
grep -q 'compliance-erase.md' "$CONTENT_REF" || fail "content-ref doc must mention erase"

[[ -f "$ROOT/deploy/docs/offboarding.md" ]] || fail "missing offboarding design"
node "$ROOT/services/control/erasures.selftest.js" || fail "erasures selftest"
(cd "$ROOT" && cargo test -p aura-compliance-erase --offline) || fail "aura-compliance-erase tests failed"

ok "compliance.erase Rust binary + Deployment"
echo "check-compliance-erase: PASS"
