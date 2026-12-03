# PuppyGraph 팩

관계형/웨어하우스 SoR 위 **zero-ETL GraphRAG**. Aura 턴 inject·`svc-memory`를 대체하지 않는다 — **온디맨드 MCP**만.

플랫폼 계약: [`deploy/docs/external-rag-mcp.md`](../../../deploy/docs/external-rag-mcp.md).  
업스트림 핀: [`UPSTREAM.md`](UPSTREAM.md).  
설치(1-pod Developer): [`../install/`](../install/).  
Aura 등록: [`../register/`](../register/).

## Developer 1-pod vs Enterprise

| | Developer (이 팩 기본) | Enterprise |
|--|--|--|
| 비용 | forever free · single Docker/K8s node | machine 과금 |
| 토폴로지 | `replicas=1` | multi-instance cluster |
| 데이터소스 | 동시 ≤2 | unlimited |
| 이 팩 범위 | 랩·내부 데모 참고 설치 | 팩 밖(테넌트 SoR) |

MSA는 Developer를 evaluation / non-production으로 둔다. 이 팩은 **랩 참고**이며 Aura SaaS로 엔진을 재호스팅하지 않는다.

## 공식 MCP vs 이 팩

| | 업스트림 `@puppygraph/mcp-server` | 이 팩 |
|--|--|--|
| Transport | stdio | **Streamable HTTP** bridge |
| Aura `mcp_invoke` | 불가 | `cfg.transport=streamable_http` |
| Tool (랩) | `puppygraph_query` 등 28개 | **`puppygraph_query`** → `POST /submitCypher` |

## 언제

- 기존 Postgres/웨어하우스 등을 **그래프 모델로 조회**해 관계 컨텍스트가 필요할 때.
- HydraDB(RustFS 네이티브 그래프)와 달리 **소스 테이블을 복사하지 않는** zero-ETL이 필요할 때.
- 랩에 RAM ≥8Gi 노드를 PuppyGraph 전용으로 둘 수 있을 때.

## 권장 MCP

- **랩 기본:** [`../install/mcp-bridge/`](../install/mcp-bridge/) — Streamable HTTP · tool `puppygraph_query` · Service `puppygraph-mcp.puppygraph.svc.cluster.local`.
- **금지(이 팩):** 클라이언트에서 `npx @puppygraph/mcp-server` stdio를 Aura `mcp_endpoint`로 등록.
