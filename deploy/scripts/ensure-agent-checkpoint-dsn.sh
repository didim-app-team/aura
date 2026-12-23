#!/usr/bin/env bash
# agent-invoke's own database login: role aura_agent → its rights → Function Secret default/aura-agent-pg.
# Tenant code can read that Secret, so it must never hold the owner's login (aura-pg-app).
# Run after apply-control-ddl.sh and apply-memory-ddl.sh. Repeatable: the password is made once, and an unchanged
# Secret does not restart Function pods. The Secret is written last, after the new login worked through the
# Pooler, so a failure leaves the previous one in place. Passwords go through stdin and Secrets only.
# Contract: deploy/docs/agent-checkpoints.md «DB 계정».
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
AURA_NS="${AURA_NS:-aura}"
FN_NS="${FN_NS:-default}"
SECRET_NAME="${SECRET_NAME:-aura-agent-pg}"
CLUSTER="${AURA_PG_CLUSTER:-aura-pg}"
WAIT_S="${AGENT_ROLE_WAIT_S:-120}"
ROLE=aura_agent
ROLE_SECRET=aura-pg-agent
POD="aura-agent-role-$$"

fail() { echo "FAIL: $*" >&2; exit 1; }
for c in kubectl python3; do command -v "$c" >/dev/null 2>&1 || fail "need $c"; done
k() { kubectl -n "$AURA_NS" "$@"; }

cm() { k get configmap aura-pg-dsn -o json | python3 -c 'import json,sys; print(json.load(sys.stdin)["data"][sys.argv[1]])' "$1"; }
HOST="$(cm AURA_DATABASE_HOST)" PORT="$(cm AURA_DATABASE_PORT)" NAME="$(cm AURA_DATABASE_NAME)" OWNER="$(cm AURA_DATABASE_USER)"
[[ -n "$HOST" && -n "$PORT" && -n "$NAME" && -n "$OWNER" ]] || fail "configmap/aura-pg-dsn is incomplete"
[[ "$HOST" == *pooler* ]] || fail "AURA_DATABASE_HOST must be the Pooler service"
[[ "$OWNER" != "$ROLE" ]] || fail "the owner's login and $ROLE must differ"

if [[ -z "$(k get secret "$ROLE_SECRET" --ignore-not-found -o json)" ]]; then
  # cnpg.io/reload: the operator sets a changed password without waiting for its next pass.
  python3 - "$AURA_NS" "$ROLE_SECRET" "$ROLE" <<'PY' | k create -f - >/dev/null
import json, secrets, sys
ns, name, role = sys.argv[1:]
print(json.dumps({"apiVersion": "v1", "kind": "Secret", "type": "kubernetes.io/basic-auth",
  "metadata": {"name": name, "namespace": ns, "labels": {"app.kubernetes.io/part-of": "aura", "cnpg.io/reload": "true"}},
  "stringData": {"username": role, "password": secrets.token_urlsafe(32)}}))
PY
  echo "OK: secret/$ROLE_SECRET created in ns $AURA_NS"
fi

# Add our role and keep the others (e.g. aura_backup): a merge patch replaces the whole list.
declared=0
for _ in 1 2 3 4 5; do
  patch="$(k get cluster.postgresql.cnpg.io "$CLUSTER" -o json | python3 -c '
import json, sys
want = {"name": sys.argv[1], "ensure": "present", "login": True, "passwordSecret": {"name": sys.argv[2]}}
cluster = json.load(sys.stdin)
roles = (cluster["spec"].get("managed") or {}).get("roles") or []
have = next((r for r in roles if r["name"] == want["name"]), {})
extra = [a for a in ("superuser", "createdb", "createrole", "replication", "bypassrls", "inRoles") if have.get(a)]
if extra or any(have.get(key) != value for key, value in want.items()):
    roles = [r for r in roles if r["name"] != want["name"]] + [want]
    print(json.dumps({"metadata": {"resourceVersion": cluster["metadata"]["resourceVersion"]}, "spec": {"managed": {"roles": roles}}}))
' "$ROLE" "$ROLE_SECRET")"
  if [[ -z "$patch" ]] || k patch cluster.postgresql.cnpg.io "$CLUSTER" --type merge -p "$patch" >/dev/null; then declared=1; break; fi
  sleep 1 # someone else changed the Cluster in between
done
[[ "$declared" == 1 ]] || fail "cannot declare role $ROLE in cluster/$CLUSTER"

trap 'k delete pod "$POD" --ignore-not-found --wait=false >/dev/null 2>&1 || true' EXIT
python3 - "$POD" "$AURA_NS" "$ROLE_SECRET" "${AURA_PSQL_IMAGE:-postgres:16-alpine}" "$HOST" "$PORT" "$NAME" <<'PY' | k create -f - >/dev/null
import json, sys
pod, ns, role_secret, image, host, port, name = sys.argv[1:]
password = lambda env, secret: {"name": env, "valueFrom": {"secretKeyRef": {"name": secret, "key": "password"}}}
print(json.dumps({"apiVersion": "v1", "kind": "Pod", "metadata": {"name": pod, "namespace": ns}, "spec": {
  "restartPolicy": "Never", "automountServiceAccountToken": False, "containers": [{"name": "psql", "image": image,
    "command": ["sleep", "600"], "env": [password("OWNER_PASSWORD", "aura-pg-app"), password("AGENT_PASSWORD", role_secret),
      {"name": "PGHOST", "value": host}, {"name": "PGPORT", "value": port}, {"name": "PGDATABASE", "value": name}]}]}}))
PY
k wait --for=condition=Ready "pod/$POD" --timeout=90s >/dev/null
as_owner() { k exec -i "$POD" -- sh -c 'PGPASSWORD="$OWNER_PASSWORD" exec psql -XAtq -v ON_ERROR_STOP=1 -U "$0" -f -' "$OWNER"; }
as_agent() { k exec -i "$POD" -- sh -c 'PGPASSWORD="$AGENT_PASSWORD" exec psql -XAtq -v ON_ERROR_STOP=1 -U "$0" -f -' "$ROLE"; }

# The operator makes the role and sets its password; PgBouncer looks the password up by itself.
end=$((SECONDS + WAIT_S))
until out="$(as_agent <<<'SELECT 1' 2>&1)" && [[ "$out" == 1 ]]; do
  if ((SECONDS >= end)); then
    fail "$ROLE cannot log in through the Pooler: $out
  See .status.managedRolesStatus of cluster/$CLUSTER. secret/$SECRET_NAME was not changed."
  fi
  sleep 2
done
as_owner <"$ROOT/deploy/sql/agent_db_role.sql" >/dev/null || fail "agent_db_role.sql — secret/$SECRET_NAME was not changed"
as_agent <<<'SELECT kind FROM agent_checkpoints LIMIT 1' >/dev/null || fail "$ROLE cannot read agent_checkpoints"
echo "OK: role $ROLE can append and read agent_checkpoints only"

k get secret "$ROLE_SECRET" -o json | python3 -c '
import base64, json, sys, urllib.parse
ns, name, role, host, port, db = sys.argv[1:]
password = base64.b64decode(json.load(sys.stdin)["data"]["password"]).decode()
url = "postgresql://%s:%s@%s:%s/%s" % (role, urllib.parse.quote(password, safe=""), host, port, db)
print(json.dumps({"apiVersion": "v1", "kind": "Secret", "type": "Opaque", "metadata": {"name": name, "namespace": ns},
  "data": {"AURA_DATABASE_URL": base64.b64encode(url.encode()).decode()}}))
' "$FN_NS" "$SECRET_NAME" "$ROLE" "$HOST" "$PORT" "$NAME" | kubectl apply -f - >/dev/null
echo "OK: secret/$SECRET_NAME in ns $FN_NS"
