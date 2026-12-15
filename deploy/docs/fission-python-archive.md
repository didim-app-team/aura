# Fission Python Package — archive (M3.6 · fastapi-env)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #2 · §4.  
일정: [ROADMAP.md](../../ROADMAP.md) M3.6.  
대칭: [`fission-node-archive.md`](fission-node-archive.md).  
multi-env: [`multi-env-followup.md`](multi-env-followup.md).

**이 문서 범위:** Python deployment archive + `python-fastapi-env` · 빌드 스크립트 · check.  
**Non-goals:** 클러스터 source-build 필수 · Node 교체 · custom-env · env 이미지에 agent/MCP bake.

---

## 결정

| 항목 | 값 |
|------|-----|
| Runtime image | `ghcr.io/fission/python-fastapi-env:1.35.0` |
| Builder image | `ghcr.io/fission/python-fastapi-builder:1.35.0` (Environment에 부착; CI는 deployment zip) |
| 엔트리 | `async def main(request: Request)` — Function `package.functionName: handler.main` |
| Package | **deployment archive** zip — deps는 **docker `python-fastapi-env` 안에서 `pip -t`** (Alpine musl · CPython 3.13; host macOS/manylinux 휠 금지 · `AURA_PYTHON_ENV_IMAGE`) · **`--platform` 고정** `AURA_TARGET_PLATFORM`(기본 `linux/amd64` = 랩 노드; arm64 호스트에서 빌드해도 노드 arch) · 압축 전 `.so` arch 가드 · 기본: agent `BUILD_INSTALL_DEPS=full` · mcp `1`(nats-py; 없으면 resolve 생략→`mcp_backend_missing`) |
| 소스 | `services/agent-invoke/python/` · `services/mcp-invoke/python/` |
| Functions | `aura-agent-invoke-py` · `aura-mcp-invoke-py` · `aura-mcp-invoke-rpc-py` |
| Environment | async=`aura-python-async` · sync=`aura-python-sync` |
| concurrency / rpp | async `concurrency:2` · `requestsPerPod:4` (Untap mitigation) · sync RPC 기본 `1`/`1` |
| MQT | **없음** — task/rpc 브리지만 |

---

## 레이아웃

| 경로 | 역할 |
|------|------|
| `services/*/python/` | 소스 정본 + `requirements.txt` |
| `deploy/scripts/build-*-python-archive.sh` | zip → `deploy/k8s/*-py/archive.zip` |
| `deploy/k8s/*-py/package.yaml` | `type: archive` · env `aura-python-*` |

---

## 검증

```bash
bash deploy/scripts/check-python-env-parity.sh
bash deploy/scripts/build-agent-invoke-python-archive.sh
bash deploy/scripts/build-mcp-invoke-python-archive.sh
```
