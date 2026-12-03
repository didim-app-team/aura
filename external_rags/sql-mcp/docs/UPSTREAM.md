# sql-mcp upstream pins

| 항목 | 값 |
|------|-----|
| Repo | [yoosungung/sql-mcp](https://github.com/yoosungung/sql-mcp) |
| Release tag | [`current`](https://github.com/yoosungung/sql-mcp/releases/tag/current) (rolling · master CD) |
| Commit (이 팩 핀) | **`5e06ee2ad5288782ff87c34fd816c36990c4da4f`** |
| Lab binary | `sql-mcp-x86_64-unknown-linux-gnu` |
| SHA-256 | `e0fad246bb6db4712c84a3f3e7e8ff722593f0bc7fe8269d7b3f0c92e690e8c2` |
| Download | `https://github.com/yoosungung/sql-mcp/releases/download/current/sql-mcp-x86_64-unknown-linux-gnu` |
| MCP HTTP | `POST /mcp` (일반 HTTP JSON · 세션형 Streamable HTTP 비사용) |
| Health | `GET /health` → `{"ok":true}` |
| Upstream k8s | 리포 `deploy/k8s/base` (`sql-mcp:local` 이미지) — 이 팩은 **Release 바이너리**로 랩 설치 |
| Upstream image | `deploy/Dockerfile` → 로컬 `sql-mcp:local` (GHCR 게시 없음 · 이 트리에 소스/이미지 벤더 금지) |
| License | 업스트림 리포 표기 따름 (패키지 SPDX 미게시) |

## Aura 랩 전제

| 항목 | 값 |
|------|-----|
| Topology | **1 Deployment · replicas=1** |
| Namespace | `sql-mcp` |
| SoR | 테넌트 DW (Postgres 등) · 시맨틱 메타는 파드 내 libSQL (`SQL_MCP_SEMANTIC_PATH`) |
| MCP path | Service `sql-mcp.sql-mcp.svc.cluster.local:8080/mcp` — **브리지 없음** |

`current`를 올릴 때 이 파일의 **commit · SHA-256** · [`../install/deployment.yaml`](../install/deployment.yaml) env 핀을 **같이** 고친다. SHA가 맞지 않으면 initContainer가 실패한다.
