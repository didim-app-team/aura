# PuppyGraph upstream pins

| 항목 | 값 |
|------|-----|
| Engine | [PuppyGraph](https://www.puppygraph.com/) — zero-ETL graph query (openCypher · Gremlin) |
| Image | `puppygraph/puppygraph` — 핀 **`1.21.0`** (`latest`는 문서 예신용; 랩은 X.Y.Z 고정) |
| MCP (공식) | npm [`@puppygraph/mcp-server`](https://www.npmjs.com/package/@puppygraph/mcp-server) — **stdio만** (Aura Streamable HTTP와 비호환) |
| HTTP Cypher | `POST /submitCypher` · port **8081** (basic auth) |
| Readiness | `GET /readyz` · port **8081** (1.15.0+) |
| Docs | [Launching in Docker](https://docs.puppygraph.com/getting-started/launching-puppygraph-in-docker/) · [AI / MCP](https://docs.puppygraph.com/ai/ai-integrations/) |
| License (engine) | **Developer** — forever free · **single node** · 동시 데이터소스 ≤2 · MSA상 evaluation / non-production 문구 있음. 프로덕션·클러스터 = Enterprise. |
| License (MCP npm) | Apache-2.0 |
| Site | [puppygraph.com](https://www.puppygraph.com) |

## Aura 랩 전제 (이 팩)

| 항목 | 값 |
|------|-----|
| Topology | **1 Deployment · replicas=1** (Developer single node) |
| Namespace | `puppygraph` |
| SoR | 테넌트/업스트림 DB·웨어하우스 (최대 2 catalogs). Aura RustFS/`aura-content`에 그래프 데이터를 두지 않음. |
| MCP path | 랩 Streamable HTTP bridge → `/submitCypher` (공식 stdio MCP 미사용) |

핀을 올릴 때 이 파일 · [`../install/deployment.yaml`](../install/deployment.yaml) · [`../install/README.md`](../install/README.md)를 **같이** 고친다.
