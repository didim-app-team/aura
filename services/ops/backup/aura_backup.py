#!/usr/bin/env python3
"""Encrypted backup of one Aura installation: PostgreSQL, the object store and K8s Secrets in one file.

Runbook: deploy/docs/backup-restore.md. Standard library only; calls `age`, `kubectl` and, when PGHOST is
set, the local PostgreSQL client tools. Plaintext only passes through pipes and memory.
"""
import argparse
import datetime
import hashlib
import hmac
import http.client
import io
import json
import os
import re
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import urllib.parse
import xml.etree.ElementTree as ET
from contextlib import contextmanager

FORMAT = {"format": "aura-backup", "version": 1}
CHUNK = 1 << 20
PART = int(os.environ.get("BACKUP_PART_BYTES", 32 << 20))  # a dump has no known length, and tar needs one: it is stored in parts
BUCKET = os.environ.get("AURA_S3_BUCKET", "aura-content")
DB = os.environ.get("PGDATABASE", "aura")
NS = os.environ.get("AURA_NS", "aura")
FN_NS = os.environ.get("AURA_FUNCTION_NS", "default")
INPUT_NS = os.environ.get("AURA_INPUT_SECRETS_NS", "aura-mcp-secrets")
KEEP_DAYS = 30

# Made again on a new installation. Everything else is backed up, so an unknown Secret is never left out.
# backup-restore.md «Secret 목록» says how each one is made.
REMADE = re.compile(
    r"aura-hmac|aura-hitl-signing|aura-nats-ca|aura-nats-mtls|nats-tls\..+|aura-pg-.+|aura-agent-pg"
    r"|rustfs-root|aura-object-store-creds|ghcr-pull|aura-backup|aura-backup-pg|aura-erase-log"
)
REMADE_TYPES = ("kubernetes.io/service-account-token", "helm.sh/release.v1")
# Made by the CNPG operator.
OPERATOR_ROLES = re.compile(r"postgres|streaming_replica|cnpg_.+")


class Fail(Exception):
    pass


def say(msg):
    print(msg, flush=True)


# ---- object store -------------------------------------------------------------------------------------


class S3:
    """Path-style S3 with SigV4 (same subset as crates/aura-s3)."""

    def __init__(self, endpoint, region, key_id, secret, bucket):
        u = urllib.parse.urlsplit(endpoint)
        if u.scheme not in ("http", "https") or not u.hostname:
            raise Fail("S3 endpoint must be http(s)://host[:port]")
        self.tls, self.host, self.port = u.scheme == "https", u.hostname, u.port
        default = 443 if self.tls else 80
        self.host_header = u.hostname if u.port in (None, default) else f"{u.hostname}:{u.port}"
        self.region, self.key_id, self.secret, self.bucket = region, key_id, secret, bucket

    def request(self, method, key=None, query=(), body=b"", size=0, sha=None, headers=None, ok=(200, 204)):
        path = "/" + urllib.parse.quote(self.bucket, safe="")
        if key is not None:
            path += "/" + urllib.parse.quote(key, safe="/~")
        qs = "&".join(f"{urllib.parse.quote(k, safe='~')}={urllib.parse.quote(v, safe='~')}" for k, v in sorted(query))
        now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        sha = sha or hashlib.sha256(b"").hexdigest()
        h = {k.lower(): v for k, v in (headers or {}).items()}
        h.update({"host": self.host_header, "x-amz-date": now, "x-amz-content-sha256": sha})
        names = ";".join(sorted(h))
        canonical = "\n".join([method, path, qs, *(f"{k}:{h[k].strip()}" for k in sorted(h)), "", names, sha])
        scope = f"{now[:8]}/{self.region}/s3/aws4_request"
        to_sign = "\n".join(["AWS4-HMAC-SHA256", now, scope, hashlib.sha256(canonical.encode()).hexdigest()])
        k = ("AWS4" + self.secret).encode()
        for part in (now[:8], self.region, "s3", "aws4_request", to_sign):
            k = hmac.new(k, part.encode(), hashlib.sha256).digest()
        h["authorization"] = f"AWS4-HMAC-SHA256 Credential={self.key_id}/{scope}, SignedHeaders={names}, Signature={k.hex()}"
        if method == "PUT":
            h["content-length"] = str(size)
        conn = (http.client.HTTPSConnection if self.tls else http.client.HTTPConnection)(self.host, self.port, timeout=60)
        try:
            conn.request(method, path + ("?" + qs if qs else ""), body=body or None, headers=h)
            res = conn.getresponse()
        except OSError as e:
            conn.close()
            raise Fail(f"S3 {method}: {e}") from None
        if res.status not in ok:
            conn.close()
            raise Fail(f"S3 {method} {self.bucket}: HTTP {res.status}")
        return res

    def list(self, prefix=""):
        out, token = {}, None
        while True:
            q = [("list-type", "2"), ("prefix", prefix)] + ([("continuation-token", token)] if token else [])
            root = ET.fromstring(self.request("GET", query=q).read())
            ns = root.tag[: root.tag.index("}") + 1] if root.tag.startswith("{") else ""
            for c in root.iter(ns + "Contents"):
                out[c.findtext(ns + "Key")] = int(c.findtext(ns + "Size"))
            token = root.findtext(ns + "NextContinuationToken")
            if not token:
                return out

    def exists(self):
        return self.request("HEAD", ok=(200, 404)).status == 200


@contextmanager
def content_store():
    """The product's bucket. Without AURA_S3_ENDPOINT it is reached through kubectl."""
    region = os.environ.get("AURA_S3_REGION", "us-east-1")
    endpoint, fwd = os.environ.get("AURA_S3_ENDPOINT"), None
    creds = os.environ.get("ACCESS_KEY_ID"), os.environ.get("ACCESS_SECRET_KEY")
    try:
        if not all(creds):
            import base64

            data = json.loads(kubectl("get", "secret", "-n", NS, "aura-object-store-creds", "-o", "json"))["data"]
            creds = tuple(base64.b64decode(data[k]).decode() for k in ("ACCESS_KEY_ID", "ACCESS_SECRET_KEY"))
        if not endpoint:
            fwd = subprocess.Popen(
                ["kubectl", "port-forward", "-n", NS, "svc/rustfs", "--address=127.0.0.1", ":9000"],
                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
            )
            m = re.search(r"127\.0\.0\.1:(\d+)", fwd.stdout.readline())
            if not m:
                raise Fail("cannot port-forward to svc/rustfs")
            drain(fwd.stdout)  # a line per connection: a full pipe would stop it
            endpoint = f"http://127.0.0.1:{m[1]}"
        yield S3(endpoint, region, *creds, BUCKET)
    finally:
        if fwd:
            fwd.terminate()
            fwd.wait()


# ---- kubernetes and postgres ----------------------------------------------------------------------------


def kubectl(*args, stdin=None):
    p = subprocess.run(["kubectl", *args], input=stdin or b"", capture_output=True)
    if p.returncode:
        # Only the kind of error: the message can quote what was sent.
        why = p.stderr.decode(errors="replace").strip().split("\n")[-1]
        raise Fail(f"kubectl {args[0]} {args[1]}: {why.split(':')[0][:120]}")
    return p.stdout


END = b"AURA-PG-END"
_primary = None


def pg_argv(tool, *args):
    """PGHOST set: local client tools (libpq variables). Otherwise as superuser inside the CNPG primary.

    The marker proves the stream is complete: `kubectl exec` can lose the end of one."""
    global _primary
    argv = ["bash", "-c", '"$@" && printf %s ' + END.decode(), "_", tool, *args]
    if os.environ.get("PGHOST"):
        return argv
    if not _primary:
        _primary = kubectl("get", "cluster", "-n", NS, "aura-pg", "-o", "jsonpath={.status.currentPrimary}").decode()
        if not _primary:
            raise Fail("CNPG cluster aura-pg has no primary")
    argv[5:5] = ["-U", "postgres"]
    return ["kubectl", "exec", "-i", "-n", NS, _primary, "-c", "postgres", "--", *argv]


def pg_error(tool, stderr):
    # DETAIL/CONTEXT/COPY lines quote rows.
    lines = [x for x in stderr.decode(errors="replace").splitlines() if "error:" in x or "ERROR:" in x]
    return Fail(f"{tool}: {lines[0][:300] if lines else 'failed'}")


def pg_read(tool, *args, stdin=None):
    p = subprocess.run(pg_argv(tool, *args), input=stdin or b"", capture_output=True)
    if p.returncode or not p.stdout.endswith(END):
        raise pg_error(tool, p.stderr)
    return p.stdout[: -len(END)]


def sql(query, stdin=None):
    how = ["-1", "-f", "-"] if stdin is not None else ["-c", query]
    out = pg_read("psql", "-XAtq", "-v", "ON_ERROR_STOP=1", "-d", DB, *how, stdin=stdin)
    return out.decode().splitlines()


def drain(stream):
    """Read a pipe in the background, so that a chatty child never blocks."""
    box = []
    t = threading.Thread(target=lambda: box.append(stream.read()), daemon=True)
    t.start()

    def result():
        t.join()
        return box[0]

    return result


def pg_dump_parts():
    args = ["-Fc", "--no-password", "-d", DB]
    with subprocess.Popen(pg_argv("pg_dump", *args), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as p:
        err, held = drain(p.stderr), b""
        while True:
            data = p.stdout.read(PART)
            held += data
            if not data:
                break
            if len(held) > PART:
                yield held[:PART]
                held = held[PART:]
        if p.wait() or not held.endswith(END):
            raise pg_error("pg_dump", err())
        if held[: -len(END)]:
            yield held[: -len(END)]


def split_secrets(items):
    keep, left = [], []
    for s in items:
        meta, labels = s["metadata"], s["metadata"].get("labels") or {}
        if s.get("type") in REMADE_TYPES or REMADE.fullmatch(meta["name"]):
            continue
        ours = labels.get("app.kubernetes.io/part-of") == "aura" or labels.get("aura.secret/managed") == "true"
        # `default` is shared with whatever else runs on the cluster.
        if meta["namespace"] == FN_NS and not ours and meta["name"] != "aura-naver-search":
            left.append(f"{meta['namespace']}/{meta['name']}")
            continue
        notes = {k: v for k, v in (meta.get("annotations") or {}).items() if not k.startswith("kubectl.kubernetes.io/")}
        clean = {"name": meta["name"], "namespace": meta["namespace"], "labels": labels, "annotations": notes}
        kept = {"apiVersion": "v1", "kind": "Secret", "metadata": clean, "type": s.get("type"), "data": s.get("data") or {}}
        keep.append(kept | ({"immutable": True} if s.get("immutable") else {}))
    return keep, left


def cluster_secrets():
    return [s for ns in (NS, INPUT_NS, FN_NS) for s in json.loads(kubectl("get", "secret", "-n", ns, "-o", "json"))["items"]]


# ---- where backups are kept --------------------------------------------------------------------------------


class Folder:
    def __init__(self, path):
        self.path = path
        os.makedirs(path, mode=0o700, exist_ok=True)

    def names(self):
        return os.listdir(self.path)

    def put(self, name, src):
        tmp = os.path.join(self.path, f".{name}.partial")
        try:
            with open(src, "rb") as r, open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "wb") as w:
                while data := r.read(CHUNK):
                    w.write(data)
                w.flush()
                os.fsync(w.fileno())
            os.rename(tmp, os.path.join(self.path, name))
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)

    def delete(self, name):
        os.unlink(os.path.join(self.path, name))

    def get(self, name, dst):
        with open(os.path.join(self.path, name), "rb") as r, open(dst, "wb") as w:
            while data := r.read(CHUNK):
                w.write(data)


class Bucket:
    def __init__(self, url):
        bucket, _, prefix = url.partition("/")
        env = {k: os.environ.get(f"BACKUP_S3_{k}", "") for k in ("ENDPOINT", "REGION", "ACCESS_KEY_ID", "SECRET_ACCESS_KEY")}
        if not bucket or not env["ENDPOINT"] or not env["ACCESS_KEY_ID"] or not env["SECRET_ACCESS_KEY"]:
            raise Fail("s3:// needs BACKUP_S3_ENDPOINT, BACKUP_S3_ACCESS_KEY_ID and BACKUP_S3_SECRET_ACCESS_KEY")
        self.s3 = S3(env["ENDPOINT"], env["REGION"] or "us-east-1", env["ACCESS_KEY_ID"], env["SECRET_ACCESS_KEY"], bucket)
        self.prefix = prefix.strip("/") + "/" if prefix.strip("/") else ""

    def names(self):
        return [k[len(self.prefix):] for k in self.s3.list(self.prefix)]

    def put(self, name, src):
        size = os.path.getsize(src)
        if size > 5 << 30:
            raise Fail("over 5 GiB: one S3 PUT cannot hold it")
        with open(src, "rb") as f:
            # The server refuses a body that does not match the signed hash.
            self.s3.request("PUT", self.prefix + name, body=f, size=size, sha=file_sha(src)).read()

    def delete(self, name):
        self.s3.request("DELETE", self.prefix + name).read()

    def get(self, name, dst):
        res = self.s3.request("GET", self.prefix + name)
        with open(dst, "wb") as w:
            while data := res.read(CHUNK):
                w.write(data)


def destination(url):
    kind, sep, rest = url.partition("://")
    if sep and kind == "file" and rest.startswith("/"):
        return Folder(rest)
    if sep and kind == "s3":
        return Bucket(rest)
    raise Fail("--dest must be file:///absolute/folder or s3://bucket[/prefix]")


def file_sha(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while data := f.read(CHUNK):
            h.update(data)
    return h.hexdigest()


def own_backups(names, site):
    """Oldest first. Only names this tool gives, for this site."""
    pattern = re.compile(rf"aura-backup-{re.escape(site)}-\d{{8}}T\d{{6}}Z\.tar\.age")
    return sorted(n for n in names if pattern.fullmatch(n))


def check_keep_days(days):
    """The erase log must outlive every backup, or a restore could bring back erased data unseen."""
    log_days = os.environ.get("AURA_ERASE_LOG_RETENTION_DAYS") or "90"
    if not log_days.isdigit() or not 1 <= days < int(log_days):
        raise Fail(f"--keep-days must be at least 1 and shorter than the erase log retention ({log_days} days)")


def prune(dest, site, keep, keep_days, now):
    """Remove this site's backups beyond the newest `keep` or older than `keep_days`."""
    own = own_backups(dest.names(), site)
    limit = now - datetime.timedelta(days=keep_days)
    old = []
    for i, n in enumerate(own):
        made = datetime.datetime.strptime(n[-24:-8], "%Y%m%dT%H%M%SZ").replace(tzinfo=datetime.timezone.utc)
        if made < limit or (keep and i < len(own) - keep):
            old.append(n)
    for n in old:
        # The checksum first: a file without one is still listed and removed next time.
        if n + ".sha256" in dest.names():
            dest.delete(n + ".sha256")
        dest.delete(n)
        say(f"removed {n}")
    return old


# ---- backup -------------------------------------------------------------------------------------------------


class Writer:
    def __init__(self, out):
        self.tar = tarfile.open(fileobj=out, mode="w|", format=tarfile.PAX_FORMAT)
        self.members = {}

    def add(self, name, source, size):
        h = hashlib.sha256()

        class Hashing(io.RawIOBase):
            def read(self, n=-1):
                data = source.read(n)
                h.update(data)
                return data

        info = tarfile.TarInfo(name)
        info.size, info.mode = size, 0o600
        self.tar.addfile(info, Hashing())
        self.members[name] = {"size": size, "sha256": h.hexdigest()}

    def add_bytes(self, name, data):
        self.add(name, io.BytesIO(data), len(data))


def write_archive(out, site):
    w = Writer(out)
    now = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")
    w.add_bytes("header.json", json.dumps(FORMAT | {"site": site, "created_at": now}).encode())
    with content_store() as store:
        # The database first, files after it: a file uploaded meanwhile is an extra, harmless copy, while the
        # other order could keep a row whose file is missing. Files deleted meanwhile are reported.
        before = store.list()
        w.add_bytes("roles.sql", pg_read("pg_dumpall", "--roles-only", "--no-role-passwords", "--no-password", "-l", DB))
        version = int(sql("SHOW server_version_num")[0]) // 10000
        for i, part in enumerate(pg_dump_parts()):
            w.add_bytes(f"pg/{i:06d}", part)
        objects = {}
        for i, key in enumerate(sorted(store.list())):
            res = store.request("GET", key, ok=(200, 404))
            if res.status == 404:
                res.read()
                continue
            name, size = f"objects/{i:08d}", int(res.headers["content-length"])
            w.add(name, res, size)
            keep = {k.lower(): v for k, v in res.headers.items() if k.lower() == "content-type" or k.lower().startswith("x-amz-meta-")}
            objects[name] = {"key": key, "headers": keep}
    gone = sorted(set(before) - {o["key"] for o in objects.values()})
    secrets, left = split_secrets(cluster_secrets())
    w.add_bytes("secrets.json", json.dumps(secrets).encode())
    manifest = FORMAT | {"site": site, "created_at": now, "pg_major": version, "objects": objects,
                         "deleted_during_backup": gone, "secrets_left_out": left, "members": w.members}
    data = json.dumps(manifest).encode()
    w.add_bytes("manifest.json", data)
    w.tar.close()
    return manifest, len(secrets)


def cmd_backup(a):
    recipients = [r.strip() for r in (a.recipient or os.environ.get("BACKUP_AGE_RECIPIENTS", "")).split(",") if r.strip()]
    if not recipients or not all(re.fullmatch(r"age1[a-z0-9]{40,}", r) for r in recipients):
        raise Fail("BACKUP_AGE_RECIPIENTS must be age public keys (age1…), separated by commas")
    if not re.fullmatch(r"[a-z0-9]([a-z0-9-]*[a-z0-9])?", a.site):
        raise Fail("--site: lower-case letters, digits and hyphens")
    if a.keep is not None and a.keep < 1:
        raise Fail("--keep must be at least 1")
    check_keep_days(a.keep_days)
    dest = destination(a.dest)
    name = f"aura-backup-{a.site}-{time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())}.tar.age"
    with tempfile.TemporaryDirectory(prefix="aura-backup-") as tmp:
        path = os.path.join(tmp, name)  # encrypted already
        age = subprocess.Popen(["age", "-o", path, *(x for r in recipients for x in ("-r", r))], stdin=subprocess.PIPE)
        try:
            manifest, secrets = write_archive(age.stdin, a.site)
            age.stdin.close()
            if age.wait():
                raise Fail("age failed")
        except BaseException:
            age.kill()
            age.wait()
            raise
        side = path + ".sha256"
        with open(side, "w") as f:
            f.write(f"{file_sha(path)}  {name}\n")
        dest.put(name, path)
        dest.put(name + ".sha256", side)
        size = os.path.getsize(path)
    if name not in dest.names():
        raise Fail("the backup is not at its destination")
    say(f"OK: {name} ({size} bytes) — PG {manifest['pg_major']}, {len(manifest['objects'])} files, {secrets} Secrets")
    if manifest["deleted_during_backup"]:
        say(f"NOTE: {len(manifest['deleted_during_backup'])} files were deleted while the backup ran")
    for s in manifest["secrets_left_out"]:
        say(f"NOTE: Secret {s} is not labelled as Aura's and is not in the backup")
    prune(dest, a.site, a.keep, a.keep_days, datetime.datetime.now(datetime.timezone.utc))


# ---- verify and restore ----------------------------------------------------------------------------------------


@contextmanager
def opened(path, identity):
    """The decrypted archive as a tar stream. Leaving it checks that age accepted all of the file."""
    r, w = os.pipe()
    os.write(w, identity)
    os.close(w)
    p = subprocess.Popen(["age", "-d", "-i", f"/dev/fd/{r}", path], stdout=subprocess.PIPE, stderr=subprocess.PIPE, pass_fds=(r,))
    os.close(r)
    err = drain(p.stderr)
    try:
        try:
            yield tarfile.open(fileobj=p.stdout, mode="r|")
            while p.stdout.read(CHUNK):
                pass
            broken = None
        except (tarfile.TarError, EOFError) as e:
            broken = e
        p.stdout.close()
        if p.wait() or broken:
            why = "wrong key" if b"no identity matched" in err() else "damaged file, or not an age file"
            raise Fail(f"cannot open the backup: {why}")
    finally:
        p.kill()
        p.wait()


def read_manifest(path, identity):
    """Reads everything once and compares it with the manifest. Returns the manifest and the Secrets."""
    seen, manifest, secrets, roles = {}, None, None, None
    with opened(path, identity) as tar:
        for i, m in enumerate(tar):
            f, h, kept = tar.extractfile(m), hashlib.sha256(), b""
            keep = m.name in ("header.json", "manifest.json", "secrets.json", "roles.sql")
            while data := f.read(CHUNK):
                h.update(data)
                kept += data if keep else b""
            if i == 0:
                head = json.loads(kept) if m.name == "header.json" else {}
                if {k: head.get(k) for k in FORMAT} != FORMAT:
                    raise Fail(f"format {head.get('format')} version {head.get('version')} is not supported (this tool: version {FORMAT['version']})")
            if m.name == "manifest.json":
                manifest = json.loads(kept)
                continue
            if m.name in seen:
                raise Fail("the backup holds a name twice")
            seen[m.name] = {"size": m.size, "sha256": h.hexdigest()}
            secrets = json.loads(kept) if m.name == "secrets.json" else secrets
            roles = kept.decode() if m.name == "roles.sql" else roles
    if not manifest or seen != manifest["members"] or secrets is None or roles is None:
        raise Fail("the contents do not match the manifest")
    return manifest, secrets, roles


def check_sidecar(path):
    side = path + ".sha256"
    if not os.path.exists(side):
        return False
    with open(side) as f:
        if f.read().split()[0] != file_sha(path):
            raise Fail("the checksum does not match: the file is damaged or was changed")
    return True


def read_identity(path):
    with (sys.stdin.buffer if path == "-" else open(path, "rb")) as f:
        data = f.read()
    if b"AGE-SECRET-KEY-" not in data:
        raise Fail("--identity must be an age private key file, or - to read it from standard input")
    return data


def cmd_verify(a):
    had = check_sidecar(a.file)
    if not a.identity:
        if not had:
            raise Fail("no .sha256 file next to the backup: give --identity")
        return say("OK: checksum matches (contents not opened: no --identity)")
    m, secrets, _ = read_manifest(a.file, read_identity(a.identity))
    say(f"OK: site {m['site']}, {m['created_at']}, PG {m['pg_major']}, {len(m['objects'])} files, {len(secrets)} Secrets")


def missing_roles(roles, existing):
    """The lines of pg_dumpall that make roles the target does not have."""
    out, names = [], []
    unquote = lambda s: s[1:-1].replace('""', '"') if s.startswith('"') else s  # noqa: E731
    ident = r'("(?:[^"]|"")+"|[^\s";]+)'
    for line in roles.splitlines():
        m = re.match(rf"(CREATE|ALTER) ROLE {ident}", line) or re.match(rf"(GRANT) .+ TO {ident}", line)
        if not m or unquote(m[2]) in existing or OPERATOR_ROLES.fullmatch(unquote(m[2])):
            continue
        out.append(line)
        if m[1] == "CREATE":
            names.append(unquote(m[2]))
    return names, "\n".join(out)


RELATIONS = """SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')"""


def backup_time(created_at):
    try:
        at = datetime.datetime.fromisoformat(created_at)
    except (TypeError, ValueError):
        raise Fail("the backup has no valid creation time") from None
    if at.tzinfo is None:
        raise Fail("the backup has no valid creation time")
    return at


def hold_for_reerase(created_at):
    """Keep the product closed until restore-reerase.sh has erased again what was erased after this backup."""
    at = backup_time(created_at)
    sql("", stdin=(
        "DELETE FROM job_runs WHERE job = 'compliance.reerase';\n"
        "INSERT INTO job_runs (job, state, ref) VALUES ('compliance.reerase', 'queued', "
        f"jsonb_build_object('backup_at', '{at.isoformat()}'));\n"
    ).encode())


def cmd_restore(a):
    check_sidecar(a.file)
    identity = read_identity(a.identity)
    m, secrets, roles = read_manifest(a.file, identity)
    backup_time(m.get("created_at"))
    say(f"backup: site {m['site']}, {m['created_at']}, PG {m['pg_major']}, {len(m['objects'])} files, {len(secrets)} Secrets")
    with content_store() as store:
        # All checks before the first change.
        full = []
        if int(sql("SHOW server_version_num")[0]) // 10000 < m["pg_major"]:
            raise Fail(f"the target PostgreSQL is older than the backup's ({m['pg_major']})")
        if sql(RELATIONS) != ["0"]:
            full.append(f"database {DB} has tables")
        bucket = store.exists()
        if bucket and store.list():
            full.append(f"bucket {BUCKET} has files")
        have = {(s["metadata"]["namespace"], s["metadata"]["name"]) for s in cluster_secrets()}
        full += [f"Secret {ns}/{n} exists" for ns, n in sorted(have) if any(s["metadata"]["namespace"] == ns and s["metadata"]["name"] == n for s in secrets)]
        for ns in sorted({s["metadata"]["namespace"] for s in secrets}):
            kubectl("get", "namespace", ns)
        if full:
            raise Fail("the target is not empty, nothing was changed: " + "; ".join(full))
        if not a.confirm:
            return say("OK: the backup is intact and the target is empty. Nothing was changed: add --confirm to restore")

        names, make = missing_roles(roles, set(sql("SELECT rolname FROM pg_roles")))
        if names:
            sql("", stdin=make.encode())
            say(f"OK: roles made without a password: {', '.join(names)}")
        if not bucket:
            store.request("PUT").read()
        with opened(a.file, identity) as tar:
            restore = None
            for t in tar:
                f = tar.extractfile(t)
                if t.name.startswith("pg/"):
                    if not restore:
                        argv = pg_argv("pg_restore", "--single-transaction", "--exit-on-error", "-d", DB)
                        restore = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                        out, err = drain(restore.stdout), drain(restore.stderr)
                    try:
                        while data := f.read(CHUNK):
                            restore.stdin.write(data)
                    except BrokenPipeError:
                        pass  # reported below
                    continue
                if restore:
                    finish_pg(restore, out, err)
                    restore = None
                    hold_for_reerase(m.get("created_at"))
                if t.name.startswith("objects/"):
                    o, meta = m["objects"][t.name], m["members"][t.name]
                    store.request("PUT", o["key"], body=f, size=t.size, sha=meta["sha256"], headers=o["headers"]).read()
        got = store.list()
    want = {o["key"]: m["members"][n]["size"] for n, o in m["objects"].items()}
    if got != want:
        raise Fail("the restored files differ from the backup")
    say(f"OK: {len(want)} files")
    for s in secrets:
        kubectl("create", "-f", "-", stdin=json.dumps(s).encode())
    say(f"OK: {len(secrets)} Secrets")
    say("Data erased on request after this backup was made is back: run deploy/scripts/restore-reerase.sh before opening (backup-restore.md «개인정보»)")


def finish_pg(p, out, err):
    try:
        p.stdin.close()
    except BrokenPipeError:
        pass
    if p.wait() or not out().endswith(END):
        raise pg_error("pg_restore (rolled back)", err())
    say("OK: database")


def cmd_list(a):
    for n in own_backups(destination(a.dest).names(), a.site):
        say(n)


def cmd_fetch(a):
    if own_backups([a.name], a.site) != [a.name]:
        raise Fail("not a backup name of this site")
    d = destination(a.dest)
    for n in (a.name, a.name + ".sha256"):
        if os.path.exists(os.path.join(a.to, n)):
            raise Fail(f"{n} is already there")
        d.get(n, os.path.join(a.to, n))
    check_sidecar(os.path.join(a.to, a.name))
    say(f"OK: {os.path.join(a.to, a.name)}")


def main():
    os.umask(0o077)
    env = os.environ.get
    p = argparse.ArgumentParser(description="Encrypted backup of PostgreSQL, object store and Secrets (deploy/docs/backup-restore.md)")
    sub = p.add_subparsers(dest="cmd", required=True)
    b = sub.add_parser("backup")
    b.add_argument("--recipient", help="age public keys, comma-separated (BACKUP_AGE_RECIPIENTS)")
    b.add_argument("--keep", type=int, default=int(env("BACKUP_KEEP")) if env("BACKUP_KEEP") else None,
                   help="afterwards keep only the newest N backups of this site (BACKUP_KEEP)")
    b.add_argument("--keep-days", type=int, default=int(env("BACKUP_KEEP_DAYS") or KEEP_DAYS),
                   help=f"afterwards remove backups of this site older than N days (BACKUP_KEEP_DAYS, default {KEEP_DAYS})")
    v = sub.add_parser("verify", help="without --identity only the checksum")
    r = sub.add_parser("restore", help="into an empty installation; without --confirm only checks")
    r.add_argument("--confirm", action="store_true")
    for x in (v, r):
        x.add_argument("--file", required=True)
        x.add_argument("--identity", required=x is r, help="age private key file, - = standard input")
    ls = sub.add_parser("list")
    f = sub.add_parser("fetch", help="copy one backup to a local folder")
    f.add_argument("--name", required=True)
    f.add_argument("--to", default=".")
    for x in (b, ls, f):
        x.add_argument("--dest", default=env("BACKUP_DEST"), required=not env("BACKUP_DEST"), help="file:///folder or s3://bucket/prefix (BACKUP_DEST)")
        x.add_argument("--site", default=env("BACKUP_SITE", "aura"), help="name of this installation (BACKUP_SITE)")
    a = p.parse_args()
    try:
        globals()["cmd_" + a.cmd](a)
    except (Fail, OSError) as e:
        sys.exit(f"FAIL: {e}")


if __name__ == "__main__":
    main()
