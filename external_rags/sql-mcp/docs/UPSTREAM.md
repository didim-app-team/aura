# sql-mcp upstream pins

| 항목 | 값 |
|------|-----|
| Repo | [yoosungung/sql-mcp](https://github.com/yoosungung/sql-mcp) |
| Release tag | [`current`](https://github.com/yoosungung/sql-mcp/releases/tag/current) (rolling · master CD) |
| Commit (이 팩 핀) | **`3f8213753483177b836a1b73ade96198fcd56a6f`** |
| Lab binary (arm64) | `sql-mcp-aarch64-unknown-linux-gnu` |
| SHA-256 (arm64) | `28e0ddac707d58180a1da146793aee84ac31834e0bf9af63aa7c8b38b16b4251` |
| Lab binary (amd64) | `sql-mcp-x86_64-unknown-linux-gnu` |
| SHA-256 (amd64) | `becd0234fc1b6429266477fe20693e1ffc6a12f9aa35ee57070cde278fc6bcfd` |
| Runtime image | **`ubuntu:24.04`** (Release gnu는 GLIBC≥2.38 · `debian:bookworm` 불가) |
| Download | `https://github.com/yoosungung/sql-mcp/releases/download/current/<asset>` |
| MCP HTTP | `POST /mcp` (일반 HTTP JSON · 세션형 Streamable HTTP 비사용) |
| Health | `GET /health` → `{"ok":true}` |
| Host gate | 기본 localhost · extras = `allowed_hosts` (TOML) ∪ `SQL_MCP_ALLOWED_HOSTS` (env) · port 없으면 listen port 자동 부가 |
| Upstream image | `deploy/Dockerfile` → `sql-mcp:local` (선택 · [`../install/build-image.sh`](../install/build-image.sh) 폴백) |
| License | 업스트림 리포 표기 따름 (패키지 SPDX 미게시) |

## Aura 랩 전제

| 항목 | 값 |
|------|-----|
| Topology | **1 Deployment · replicas=1** (바이너리 단독 · host-proxy 없음) |
| Namespace | `sql-mcp` |
| Arch | initContainer `uname -m` → aarch64 또는 x86_64 Release 에셋 |
| SoR | 테넌트 DW (Postgres 등) · 시맨틱 메타는 파드 내 libSQL (`SQL_MCP_SEMANTIC_PATH`) |
| MCP path | Service `sql-mcp.sql-mcp.svc.cluster.local:8080/mcp` — **브리지/sidecar 없음** |
| Lab Host | `SQL_MCP_ALLOWED_HOSTS` + [`../install/config.toml`](../install/config.toml) `allowed_hosts`에 ClusterIP FQDN |

`current`를 올릴 때 이 파일의 **commit · SHA-256(양쪽)** · [`../install/deployment.yaml`](../install/deployment.yaml) initContainer SHA를 **같이** 고친다.
