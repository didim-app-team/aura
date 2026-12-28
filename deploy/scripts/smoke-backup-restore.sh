#!/usr/bin/env bash
# Backup and restore from end to end between two throwaway installations on this machine: real PostgreSQL
# with the product DDL, RustFS and kube-apiserver, fake data. No cluster is used.
# Needs in PATH: initdb, pg_ctl, psql, pg_dump … (PostgreSQL 18 with pgvector), age, age-keygen, rustfs,
# etcd, kube-apiserver, kubectl, openssl, python3. Where to get them: deploy/docs/backup-restore.md «테스트».
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TOOL="$ROOT/services/ops/backup/aura_backup.py"
fail() { echo "FAIL: $*" >&2; exit 1; }
for c in initdb pg_ctl psql pg_dump pg_dumpall pg_restore age age-keygen rustfs etcd kube-apiserver kubectl openssl python3; do
  command -v "$c" >/dev/null || fail "missing $c"
done
TMP="$(mktemp -d)"
PIDS=()
cleanup() {
  local x
  for x in a b; do pg_ctl -D "$TMP/$x/pg" -m immediate stop >/dev/null 2>&1 || true; done
  [[ ${#PIDS[@]} -eq 0 ]] || kill "${PIDS[@]}" 2>/dev/null || true
  wait 2>/dev/null || true
  rm -rf "$TMP"
}
trap cleanup EXIT
unset KUBECONFIG PGHOST PGUSER PGPASSWORD PGDATABASE
port() { python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])'; }

# ---- stand-in kubectl: `exec` runs here, the CNPG object and port-forward are answered, the rest is real
mkdir "$TMP/bin"
KUBECTL_REAL="$(command -v kubectl)"
export KUBECTL_REAL
cat >"$TMP/bin/kubectl" <<'K'
#!/usr/bin/env bash
case "$1 $2" in
  "get cluster") printf aura-pg-1 ;;
  "exec "*) while [[ "$1" != -- ]]; do shift; done; shift; PGHOST="$SITE_DIR" exec "$@" ;;
  "port-forward "*) # as the real one: a line per connection, and it stops when nobody reads them
    echo "Forwarding from 127.0.0.1:$SITE_S3_PORT -> 9000"
    for _ in $(seq 1 5000); do echo "Handling connection for $SITE_S3_PORT"; done
    touch "$SITE_DIR/forwarded"; exec sleep 600 ;;
  *) exec "$KUBECTL_REAL" --kubeconfig "${SITE_KUBECONFIG:-$SITE_DIR/kubeconfig}" "$@" ;;
esac
K
chmod +x "$TMP/bin/kubectl"

openssl genrsa -out "$TMP/sa.key" 2048 2>/dev/null
start_site() { # a|b
  local d="$TMP/$1" pg s3 api etcd peer
  mkdir "$d" "$d/s3" "$d/etcd"
  pg="$(port)"; s3="$(port)"; api="$(port)"; etcd="$(port)"; peer="$(port)"
  cat >"$d/env" <<V
export SITE_DIR=$d SITE_S3_PORT=$s3 PGPORT=$pg PATH=$TMP/bin:$PATH
V
  initdb -D "$d/pg" -U postgres -A trust >/dev/null
  pg_ctl -D "$d/pg" -l "$d/pg.log" -w -o "-p $pg -k $d -c listen_addresses=127.0.0.1" start >/dev/null
  RUSTFS_ADDRESS="127.0.0.1:$s3" RUSTFS_CONSOLE_ENABLE=false RUSTFS_REGION=us-east-1 RUSTFS_OBS_LOG_DIRECTORY="$d/s3log" \
    RUSTFS_ACCESS_KEY="key-$1" RUSTFS_SECRET_KEY="secret-of-$1-0123456789" rustfs "$d/s3" >"$d/rustfs.log" 2>&1 &
  PIDS+=($!)
  etcd --data-dir "$d/etcd" --listen-client-urls "http://127.0.0.1:$etcd" --advertise-client-urls "http://127.0.0.1:$etcd" \
    --listen-peer-urls "http://127.0.0.1:$peer" >"$d/etcd.log" 2>&1 &
  PIDS+=($!)
  echo "admin-$1,admin,1,system:masters" >"$d/tokens"
  kube-apiserver --etcd-servers "http://127.0.0.1:$etcd" --secure-port "$api" --bind-address 127.0.0.1 --cert-dir "$d/certs" \
    --token-auth-file "$d/tokens" --authorization-mode RBAC --service-cluster-ip-range 10.96.0.0/24 \
    --service-account-issuer https://test --service-account-key-file "$TMP/sa.key" --service-account-signing-key-file "$TMP/sa.key" \
    --disable-admission-plugins ServiceAccount >"$d/api.log" 2>&1 &
  PIDS+=($!)
  "$KUBECTL_REAL" --kubeconfig "$d/kubeconfig" config set-cluster t --server "https://127.0.0.1:$api" --insecure-skip-tls-verify >/dev/null
  "$KUBECTL_REAL" --kubeconfig "$d/kubeconfig" config set-credentials t --token "admin-$1" >/dev/null
  "$KUBECTL_REAL" --kubeconfig "$d/kubeconfig" config set-context t --cluster t --user t >/dev/null
  "$KUBECTL_REAL" --kubeconfig "$d/kubeconfig" config use-context t >/dev/null
}
# in_site a command…  — runs with that installation as the target
in_site() { ( source "$TMP/$1/env"; shift; "$@" ); }
q() { local s="$1"; shift; in_site "$s" env PGHOST="$TMP/$s" PGUSER=postgres psql -XAtq -v ON_ERROR_STOP=1 "$@"; }

echo "== two empty installations =="
start_site a
start_site b
for x in a b; do
  for _ in $(seq 1 120); do in_site "$x" kubectl get --raw /readyz >/dev/null 2>&1 && break; sleep 0.5; done
  in_site "$x" kubectl get --raw /readyz >/dev/null || fail "kube-apiserver $x: $(tail -3 "$TMP/$x/api.log")"
  # What a fresh installation has: CNPG's database, RustFS and its credentials, namespaces.
  q "$x" -d postgres -c "CREATE ROLE aura LOGIN" -c "CREATE DATABASE aura OWNER aura"
  q "$x" -d aura -c "CREATE EXTENSION vector"
  in_site "$x" kubectl create namespace aura >/dev/null
  in_site "$x" kubectl create namespace aura-mcp-secrets >/dev/null
  in_site "$x" kubectl create namespace default >/dev/null 2>&1 || true
  in_site "$x" kubectl -n aura create secret generic aura-object-store-creds \
    --from-literal=ACCESS_KEY_ID="key-$x" --from-literal=ACCESS_SECRET_KEY="secret-of-$x-0123456789" >/dev/null
done

echo "== fake data in a =="
mapfile -t DDL < <(for s in control memory; do
  sed -n '/^ENSURE_FILES=(/,/^)/p' "$ROOT/deploy/scripts/apply-$s-ddl.sh"
done | grep '\.sql' | tr -d ' ')
[[ ${#DDL[@]} -gt 5 ]] || fail "cannot read ENSURE_FILES"
for f in "${DDL[@]}"; do q a -U aura -d aura -f "$ROOT/deploy/sql/$f" >/dev/null 2>&1 || fail "$f"; done
T1=11111111-1111-4111-8111-111111111111 T2=22222222-2222-4222-8222-222222222222
q a -d aura >/dev/null <<SQL
CREATE ROLE report_reader LOGIN PASSWORD 'db-password-canary';
GRANT pg_monitor TO report_reader;
GRANT SELECT ON memory_chat_sessions TO report_reader;
INSERT INTO memory_chat_sessions (tenant_id, session_id, principal_id, agent_name, agent_version, title)
  SELECT CASE WHEN i % 3 = 0 THEN '$T2' ELSE '$T1' END::uuid, 's' || i, 'p' || i % 5, 'agent', '1', E'한글 제목\t' || i
  FROM generate_series(1, 200) i;
INSERT INTO memory_items (tenant_id, principal_id, session_id, memory_type, content, metadata)
  SELECT '$T1', 'p1', 's1', (ARRAY['short_term','long_term','episodic','semantic'])[1 + i % 4]::memory_type,
         'row-canary-' || i || repeat(md5(i::text), 40), jsonb_build_object('n', i)
  FROM generate_series(1, 3000) i;
INSERT INTO memory_embeddings (item_id, tenant_id, memory_type, model, version, model_key, dims, embedding)
  SELECT id, tenant_id, memory_type, 'BAAI/bge-m3', '1', 'BAAI/bge-m3:1', 1024, array_fill(0.5::real, ARRAY[1024])::vector::halfvec
  FROM memory_items WHERE memory_type = 'long_term' LIMIT 50;
SQL
cat >"$TMP/files.py" <<'PY'
import hashlib, json, os, sys
sys.dont_write_bytecode = True
sys.path.insert(0, os.environ["TOOL_DIR"])
import aura_backup as b
site, what, name, bucket = (sys.argv[1:] + ["", "aura-content"][len(sys.argv) - 3:])[:4]
s3 = b.S3(f"http://127.0.0.1:{os.environ['SITE_S3_PORT']}", "us-east-1", f"key-{site}", f"secret-of-{site}-0123456789", bucket)
def put(key, data, **h):
    s3.request("PUT", key, body=data, size=len(data), sha=hashlib.sha256(data).hexdigest(), headers={k.replace("_", "-"): v for k, v in h.items()}).read()
if what == "bucket":
    s3.request("PUT").read()
elif what == "fill":
    s3.request("PUT").read()
    put("tenants/t1/refs/2026/12/a b+c&d=한글.txt", b"file-canary", content_type="text/plain; charset=utf-8", x_amz_meta_owner="p1")
    put("tenants/t1/refs/2026/12/empty", b"")
    put("tenants/t1/bundles/agent/x/1/bundle.zip", os.urandom(9_000_000), content_type="application/zip")
    for i in range(1100):  # more than one listing page
        put(f"tenants/t2/refs/{i:04d}", str(i).encode())
elif what == "put":
    put(name, b"mine")
elif what == "delete":
    s3.request("DELETE", name).read()
elif what == "names":
    print("\n".join(sorted(s3.list())))
else:
    out = {}
    for key in s3.list():
        r = s3.request("GET", key)
        out[key] = [hashlib.sha256(r.read()).hexdigest(), r.headers["content-type"], r.headers.get("x-amz-meta-owner")]
    print(json.dumps(out, sort_keys=True, indent=1, ensure_ascii=False))
PY
export TOOL_DIR="$ROOT/services/ops/backup"
files() { in_site "$1" python3 "$TMP/files.py" "$@"; }
files a fill
sec() { in_site a kubectl -n "$1" create secret generic "$2" --from-literal="${@:3}" >/dev/null; }
sec aura aura-oauth2-proxy client-secret=k8s-canary-1
sec aura aura-hmac AURA_HMAC_SECRET=made-again
sec aura nats-tls.aura-gateway tls.key=made-again
sec aura-mcp-secrets aura-shared-notion $'token=k8s-canary-2\nline two'
sec aura-mcp-secrets aus-0123456789 value=k8s-canary-3
sec default by-admin key=k8s-canary-4
sec default other-app key=not-ours
in_site a kubectl -n default label secret by-admin aura.secret/managed=true >/dev/null
in_site a kubectl -n aura-mcp-secrets label secret aus-0123456789 aura.secret/scope=personal app.kubernetes.io/part-of=aura >/dev/null

backup() { in_site "$1" env TMPDIR="$TMP/work" python3 -B "$TOOL" "${@:2}"; }
mkdir "$TMP/work" "$TMP/out"
age-keygen -o "$TMP/key" 2>/dev/null; age-keygen -o "$TMP/wrong" 2>/dev/null; age-keygen -o "$TMP/spare" 2>/dev/null
PUB="$(age-keygen -y "$TMP/key"),$(age-keygen -y "$TMP/spare")"
refuse() { # expected-text command…
  local want="$1" got; shift
  if got="$("$@" 2>&1)"; then fail "accepted: $* → $got"; fi
  grep -qF "$want" <<<"$got" || fail "wanted «$want», got: $got"
  ! grep -qE 'canary|AGE-SECRET' <<<"$got" || fail "secret in the output"
  echo "OK: refused — $(tail -1 <<<"$got" | cut -c1-140)"
}

echo "== backup to a folder =="
refuse "age public keys" backup a backup --dest "file://$TMP/out" --recipient "$(grep AGE-SECRET "$TMP/key")"
# Small parts, so that the dump is stored in many.
BACKUP_PART_BYTES=20000 backup a backup --dest "file://$TMP/out" --recipient "$PUB" --site lab | tee "$TMP/log"
[[ -e "$TMP/a/forwarded" ]] || fail "nobody reads the output of port-forward"
FILE="$(ls "$TMP"/out/aura-backup-lab-*.tar.age)"
grep -q "NOTE: Secret default/other-app" "$TMP/log" || fail "a Secret was left out silently"
[[ "$(stat -c %a "$FILE")" == 600 && -z "$(ls -A "$TMP/work")" ]] || fail "file mode or leftovers"
! grep -aqE 'canary|made-again' "$FILE" "$TMP/log" || fail "plaintext in the backup or the log"
(cd "$TMP/out" && sha256sum -c --quiet ./*.sha256) || fail "sha256sum -c"
backup a verify --file "$FILE"
backup a verify --file "$FILE" --identity "$TMP/key"
backup a verify --file "$FILE" --identity - <"$TMP/spare"
[[ "$(age -d -i "$TMP/key" "$FILE" | tar -t | grep -c ^pg/)" -gt 5 ]] || fail "the dump is in one part"
age -d -i "$TMP/key" "$FILE" | tar -xO secrets.json roles.sql >"$TMP/inside"
for n in 1 2 3 4; do grep -q "$(printf 'k8s-canary-%s' "$n" | base64 | cut -c1-14)" "$TMP/inside" || fail "k8s-canary-$n is missing"; done
! grep -qE "$(printf made-again | base64 | cut -c1-12)|PASSWORD|SCRAM" "$TMP/inside" || fail "a remade Secret or a role password is inside"

echo "== refused restores =="
restore() { backup "$1" restore --file "${2:-$FILE}" --identity "${3:-$TMP/key}" "${@:4}"; }
bad() { cp "$FILE" "$TMP/$1.age"; }
bad flipped; python3 - "$TMP/flipped.age" <<'PY'
import sys
with open(sys.argv[1], "r+b") as f:
    f.seek(5_000_000); c = f.read(1); f.seek(5_000_000); f.write(bytes([c[0] ^ 1]))
PY
bad short; truncate -s -100000 "$TMP/short.age"
bad summed; cp "$TMP/flipped.age" "$TMP/summed.age"; sed "s|  .*|  summed.age|" "$FILE.sha256" >"$TMP/summed.age.sha256"
age -d -i "$TMP/key" "$FILE" >"$TMP/plain.tar"
remake() { python3 - "$TMP/plain.tar" "$1" <<'PY' | age -r "$(age-keygen -y "$TMP/key")" -o "$TMP/$1.age"
import io, sys, tarfile
src, out = tarfile.open(sys.argv[1]), tarfile.open(fileobj=sys.stdout.buffer, mode="w|", format=tarfile.PAX_FORMAT)
for m in src:
    data = src.extractfile(m).read()
    if sys.argv[2] == "future" and m.name == "header.json":
        data = data.replace(b'"version": 1', b'"version": 2')
    if sys.argv[2] == "changed" and m.name == "pg/000000":
        data = data[:-1] + b"x"
    if sys.argv[2] == "missing" and m.name == "objects/00000003":
        continue
    m.size = len(data)
    out.addfile(m, io.BytesIO(data))
out.close()
PY
}
remake future; remake changed; remake missing
refuse "wrong key" restore b "$FILE" "$TMP/wrong" --confirm
refuse "damaged" restore b "$TMP/flipped.age" "$TMP/key" --confirm
refuse "damaged" restore b "$TMP/short.age" "$TMP/key" --confirm
refuse "checksum does not match" restore b "$TMP/summed.age" "$TMP/key" --confirm
refuse "version 2 is not supported" restore b "$TMP/future.age" "$TMP/key" --confirm
refuse "do not match the manifest" restore b "$TMP/changed.age" "$TMP/key" --confirm
refuse "do not match the manifest" restore b "$TMP/missing.age" "$TMP/key" --confirm
rm "$TMP/plain.tar" "$TMP/inside"
refuse "database aura has tables" restore a "$FILE" "$TMP/key" --confirm
q b -d aura -c "CREATE TABLE mine (x int)"
refuse "database aura has tables" restore b "$FILE" "$TMP/key" --confirm
q b -d aura -c "DROP TABLE mine"
files b bucket
files b put mine
refuse "bucket aura-content has files" restore b "$FILE" "$TMP/key" --confirm
files b delete mine
in_site b kubectl -n aura-mcp-secrets create secret generic aus-0123456789 --from-literal=value=mine >/dev/null
refuse "Secret aura-mcp-secrets/aus-0123456789 exists" restore b "$FILE" "$TMP/key" --confirm
in_site b kubectl -n aura-mcp-secrets delete secret aus-0123456789 >/dev/null
restore b
q b -d aura -c "CREATE FUNCTION memory_session_lock_id(uuid, text) RETURNS bigint LANGUAGE sql AS 'SELECT 1::bigint'"
refuse "pg_restore (rolled back)" restore b "$FILE" "$TMP/key" --confirm
q b -d aura -c "DROP FUNCTION memory_session_lock_id(uuid, text)"
nothing() { [[ "$(q b -d aura -c "SELECT count(*) FROM pg_tables WHERE schemaname='public'")" == 0 && -z "$(files b names)" ]] || fail "$1 changed the target"; }
nothing "a check or a refused restore"

echo "== restore into b and compare =="
restore b "$FILE" "$TMP/key" --confirm | tee "$TMP/log"
[[ "$(q b -U aura -d aura -c "SELECT state FROM job_runs WHERE job = 'compliance.reerase' AND ref ? 'backup_at'")" == queued ]] \
  || fail "the restore did not hold the product for re-erasing"
refuse "restore-reerase.sh" in_site b bash "$ROOT/deploy/scripts/restore-gate.sh"
q b -d aura -c "DELETE FROM job_runs WHERE job = 'compliance.reerase'"
in_site b bash "$ROOT/deploy/scripts/restore-gate.sh" || fail "restore-gate.sh refuses without a pending re-erase"
dump_all() { # everything in the database as text: schema with owners, grants, policies; then every row
  in_site "$1" env PGHOST="$TMP/$1" pg_dump -U postgres -d aura --schema-only --restrict-key=x
  local t
  for t in $(q "$1" -d aura -c "SELECT format('%I.%I', schemaname, tablename) FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema') ORDER BY 1"); do
    echo "$t $(q "$1" -d aura -c "SELECT count(*), md5(string_agg(md5(t::text), '' ORDER BY md5(t::text))) FROM ONLY $t t")"
  done
  q "$1" -d aura -c "SELECT sequencename, last_value FROM pg_sequences ORDER BY 1"
  q "$1" -d postgres -c "SELECT rolname, rolsuper, rolbypassrls, rolcanlogin, rolinherit, (SELECT string_agg(g.rolname, ',' ORDER BY g.rolname) FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid WHERE m.member = r.oid) FROM pg_roles r WHERE rolname !~ '^pg_' ORDER BY 1"
}
same() { # name a b
  cmp -s "$2" "$3" || fail "$1 differs: $(diff "$2" "$3" | sed -n 1,5p | cut -c1-200)"
  echo "OK: $1 identical ($(wc -l <"$2") lines)"
}
for x in a b; do
  dump_all "$x" >"$TMP/$x.db"
  files "$x" sums >"$TMP/$x.files"
  in_site "$x" kubectl get secret -A -o json | python3 -c '
import json, sys
made = {"aura-hmac", "nats-tls.aura-gateway", "aura-object-store-creds", "other-app"}
for s in json.load(sys.stdin)["items"]:
    if s["metadata"]["name"] not in made and not s["metadata"]["namespace"].startswith("kube-"):
        print(json.dumps([s["metadata"][k] for k in ("namespace", "name")] + [s["metadata"].get("labels"), s["type"], s["data"]], sort_keys=True))' >"$TMP/$x.secrets"
done
grep -q "memory_items_long_term 750" <(tr '|' ' ' <"$TMP/a.db") || fail "the comparison does not see the rows"
[[ "$(wc -l <"$TMP/a.secrets")" == 4 ]] || fail "expected 4 Secrets"
same database "$TMP/a.db" "$TMP/b.db"
same files "$TMP/a.files" "$TMP/b.files"
same Secrets "$TMP/a.secrets" "$TMP/b.secrets"
for x in a b; do
  seen() { q "$x" -U aura -d aura -c "SELECT set_config('app.tenant_id', '$1', false)" -c "SELECT count(*) FROM memory_chat_sessions" | tail -1; }
  [[ "$(seen $T1) $(seen $T2) $(seen '')" == "134 66 0" ]] || fail "row level security in $x: $(seen $T1) $(seen $T2) $(seen '')"
done
echo "OK: row level security separates tenants in both"
for f in "${DDL[@]}"; do q b -U aura -d aura -f "$ROOT/deploy/sql/$f" >/dev/null 2>&1 || fail "$f after the restore"; done
dump_all b >"$TMP/b2.db"
same "database after the product DDL ran on it" "$TMP/b.db" "$TMP/b2.db"

echo "== as the CronJob runs it, to S3, keeping two =="
files b bucket "" keep-here
q a -d postgres -c "CREATE ROLE aura_backup LOGIN BYPASSRLS IN ROLE pg_read_all_data"
in_site a kubectl apply -k "$ROOT/deploy/k8s/backup" >/dev/null
[[ "$(in_site a kubectl -n aura get cronjob aura-backup -o jsonpath='{.spec.suspend}')" == true ]] || fail "the CronJob is not suspended"
in_site a kubectl apply --dry-run=server -f "$ROOT/deploy/k8s/backup/settings.example.yaml" >/dev/null
sed "s/token: .*/token: $(in_site a kubectl -n aura create token aura-backup)/" "$TMP/a/kubeconfig" >"$TMP/a/sa-kubeconfig"
can() { in_site a env SITE_KUBECONFIG="$TMP/a/sa-kubeconfig" kubectl auth can-i "$@" 2>/dev/null || true; }
[[ "$(can list secrets -n default) $(can create secrets -n aura) $(can create pods/exec -n aura) $(can list secrets -n kube-system)" == "yes no no no" ]] || fail "RBAC"
B_S3="$(source "$TMP/b/env"; echo "$SITE_S3_PORT")"
# Names a careless rule would remove: another site, another file, a longer name.
for n in aura-backup-labx-20200101T000000Z.tar.age aura-backup-20200101T000000Z.tar.age aura-backup-lab-20200101T000000Z.tar.age.txt notes.txt; do
  files b put "aura/$n" keep-here
done
files b put aura/aura-backup-lab-20200101T000000Z.tar.age keep-here
files b put aura/aura-backup-lab-20200101T000000Z.tar.age.sha256 keep-here
for _ in 1 2 3; do
  SRC_PG="$(source "$TMP/a/env"; echo "$PGPORT")" SRC_S3="$(source "$TMP/a/env"; echo "$SITE_S3_PORT")"
  in_site a env SITE_KUBECONFIG="$TMP/a/sa-kubeconfig" TMPDIR="$TMP/work" PGHOST=127.0.0.1 PGPORT="$SRC_PG" PGUSER=aura_backup \
    AURA_S3_ENDPOINT="http://127.0.0.1:$SRC_S3" ACCESS_KEY_ID=key-a ACCESS_SECRET_KEY=secret-of-a-0123456789 \
    BACKUP_AGE_RECIPIENTS="$PUB" BACKUP_SITE=lab BACKUP_KEEP=2 BACKUP_DEST=s3://keep-here/aura \
    BACKUP_S3_ENDPOINT="http://127.0.0.1:$B_S3" BACKUP_S3_ACCESS_KEY_ID=key-b BACKUP_S3_SECRET_ACCESS_KEY=secret-of-b-0123456789 \
    python3 -B "$TOOL" backup
  sleep 1
done
files b names "" keep-here >"$TMP/kept"
[[ "$(wc -l <"$TMP/kept")" == 8 && "$(grep -c 'lab-2.*age$' "$TMP/kept")" == 2 ]] || fail "retention: $(cat "$TMP/kept")"
echo "OK: two backups with checksums kept, four other files untouched"
s3dest() { in_site a env BACKUP_SITE=lab BACKUP_DEST=s3://keep-here/aura BACKUP_S3_ENDPOINT="http://127.0.0.1:$B_S3" \
  BACKUP_S3_ACCESS_KEY_ID=key-b BACKUP_S3_SECRET_ACCESS_KEY=secret-of-b-0123456789 python3 -B "$TOOL" "$@"; }
LAST="$(s3dest list | tail -1)"
mkdir "$TMP/got"
s3dest fetch --name "$LAST" --to "$TMP/got"
backup a verify --file "$TMP/got/$LAST" --identity "$TMP/key"

files b put aura/aura-backup-lab-20200101T000000Z.tar.age keep-here
sleep 1
s3dest backup --recipient "$PUB" --keep 10 >/dev/null
files b names "" keep-here >"$TMP/kept"
! grep -q 'lab-20200101T000000Z.tar.age$' "$TMP/kept" || fail "a backup older than 30 days was kept"
[[ "$(grep -c 'lab-2.*age$' "$TMP/kept")" == 3 ]] || fail "age retention: $(cat "$TMP/kept")"
echo "OK: backups older than 30 days removed"

echo "== a backup that fails leaves nothing =="
refuse "pg_dump" in_site a env SITE_KUBECONFIG="$TMP/a/sa-kubeconfig" TMPDIR="$TMP/work" PGHOST=127.0.0.1 PGUSER=aura \
  AURA_S3_ENDPOINT="http://127.0.0.1:$SRC_S3" ACCESS_KEY_ID=key-a ACCESS_SECRET_KEY=secret-of-a-0123456789 \
  python3 -B "$TOOL" backup --dest "file://$TMP/none" --recipient "$PUB"
[[ -z "$(ls -A "$TMP/none")" && -z "$(ls -A "$TMP/work")" ]] || fail "leftovers of a failed backup"
echo "smoke-backup-restore: PASS"
