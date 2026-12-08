# sql-mcp upstream pins

| 항목 | 값 |
|------|-----|
| Repo | [yoosungung/sql-mcp](https://github.com/yoosungung/sql-mcp) |
| Release tag | [`current`](https://github.com/yoosungung/sql-mcp/releases/tag/current) (rolling · master CD) |
| Commit (이 팩 핀) | **`5ffe29dfb06353209ecde252403d096b688013d1`** |
| Lab binary (arm64) | `sql-mcp-aarch64-unknown-linux-gnu` |
| SHA-256 (arm64) | `beb05681620b02bc6e7cbaad9a477b058e782a61fa5e07e578f25f3789522f32` |
| Lab binary (amd64) | `sql-mcp-x86_64-unknown-linux-gnu` |
| SHA-256 (amd64) | `6dcb873ec91b3939b2e432abc3b45d9b5c1c073c1ee93c20f9a16d3af3c3fd45` |
| Download | `https://github.com/yoosungung/sql-mcp/releases/download/current/<asset>` |
| MCP HTTP | `POST /mcp` (일반 HTTP JSON · 세션형 Streamable HTTP 비사용) |
| Health | `GET /health` → `{"ok":true}` |
| Host gate | 업스트림 MCP는 **localhost Host만** 허용 → 랩은 nginx sidecar(`host-proxy`)가 ClusterIP Host를 `127.0.0.1:8081`로 재작성 |
| Upstream image | `deploy/Dockerfile` → `sql-mcp:local` (선택 · [`../install/build-image.sh`](../install/build-image.sh) 폴백) |
| License | 업스트림 리포 표기 따름 (패키지 SPDX 미게시) |

## Aura 랩 전제

| 항목 | 값 |
|------|-----|
| Topology | **1 Deployment · replicas=1** (sql-mcp + host-proxy) |
| Namespace | `sql-mcp` |
| Arch | initContainer `uname -m` → aarch64 또는 x86_64 Release 에셋 |
| SoR | 테넌트 DW (Postgres 등) · 시맨틱 메타는 파드 내 libSQL (`SQL_MCP_SEMANTIC_PATH`) |
| MCP path | Service `sql-mcp.sql-mcp.svc.cluster.local:8080/mcp` — **브리지 없음** (Host는 sidecar) |

`current`를 올릴 때 이 파일의 **commit · SHA-256(양쪽)** · [`../install/deployment.yaml`](../install/deployment.yaml) initContainer SHA를 **같이** 고친다.
