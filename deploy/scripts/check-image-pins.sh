#!/usr/bin/env bash
# No manifest, Dockerfile or script may run an image without a version (deploy/docs/infra-version-pins.md).
# Usage: check-image-pins.sh [dir]   (dir: another tree, for the self-test below)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"

unpinned() { # <dir>: prints "file:line: image" for every image with no tag, or with :latest
  python3 - "$1" <<'PY'
import pathlib, re, sys

root = pathlib.Path(sys.argv[1])
SKIP = {"node_modules", "target", ".venv", ".git", "dist", ".claude"}
REF = r"[\"']?([\w./:@${}-]+)"
IMAGE = re.compile(r"(?:^\s*(?:-\s+)?image(?:Name)?:\s+|--image[= ])" + REF)
FROM = re.compile(r"^\s*FROM\s+(?:--\S+\s+)*" + REF + r"(?:\s+AS\s+(\S+))?", re.I)
DEFAULT = re.compile(r"\w*(?:IMAGE|IMG)\w*=[\"']?(?:\$\{\w+:-)?([\w./@-]+(?::[\w./@:-]+)?)")
for path in sorted(p for d in ("deploy", "services", "external_rags", "scaffolds", "mcp_connectors") for p in (root / d).rglob("*")):
    if SKIP & set(path.parts) or not path.is_file():
        continue
    if path.name == "check-image-pins.sh":  # its own examples
        continue
    docker = path.name.startswith("Dockerfile")
    if not docker and path.suffix not in {".yaml", ".yml", ".sh"}:
        continue
    stages = {"scratch"}
    for n, line in enumerate(path.read_text().splitlines(), 1):
        code = line.split(" #")[0]
        if code.lstrip().startswith("#"):
            continue
        found = []
        if docker:
            m = FROM.match(code)
            if m:
                if m[1] not in stages:
                    found.append(m[1])
                stages.add(m[2] or "")
        else:
            found += [m[1] for m in IMAGE.finditer(code)]
            if path.suffix == ".sh":
                found += [m[1] for m in DEFAULT.finditer(code) if "/" in m[1]]
        for ref in found:
            if "$" in ref or "@sha256:" in ref:  # variables are checked where they get their value
                continue
            tag = ref.rsplit("/", 1)[-1].partition(":")[2]
            if tag in ("", "latest"):
                print(f"{path.relative_to(root)}:{n}: {ref}")
PY
}

# The check itself: it must see each form, and must not flag a pinned one.
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/deploy"
printf 'image: a/b:latest\n  - image: a/b\nimage: a/b:1.2\nimage: h:5000/a@sha256:00\n# image: a/b:latest\nimageName: "a/c"\n' >"$T/deploy/x.yaml"
printf 'kubectl run p --image=busybox --command\nIMG="${IMG:-a/b:latest}"\nIMG="${IMG:-a/b:1}"\n' >"$T/deploy/x.sh"
printf 'FROM node:latest AS build\nFROM build\nFROM node:22 AS two\nFROM scratch\n' >"$T/deploy/Dockerfile"
got="$(unpinned "$T" | cut -d' ' -f1 | xargs)"
want="deploy/Dockerfile:1: deploy/x.sh:1: deploy/x.sh:2: deploy/x.yaml:1: deploy/x.yaml:2: deploy/x.yaml:6:"
[[ "$got" == "$want" ]] || { echo "FAIL: self-test: got $got" >&2; exit 1; }

bad="$(unpinned "${1:-$ROOT}")"
[[ -z "$bad" ]] || { echo "FAIL: images without a version:" >&2; echo "$bad" >&2; exit 1; }
echo "check-image-pins: PASS"
