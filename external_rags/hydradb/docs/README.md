# HydraDB 팩

GraphRAG / 관계형 컨텍스트용 외부 RAG. Aura 턴 inject·`svc-memory`를 대체하지 않는다 — **온디맨드 MCP**만.

플랫폼 계약: [`deploy/docs/external-rag-mcp.md`](../../../deploy/docs/external-rag-mcp.md).  
업스트림 핀: [`UPSTREAM.md`](UPSTREAM.md).  
설치(RustFS): [`../install/`](../install/).  
Aura 등록: [`../register/`](../register/).

## docs.hydradb.com v2 (클라우드) vs 이 팩 (OSS + RustFS)

| | [docs v2 Introduction](https://docs.hydradb.com/get-started/v2/introduction) | 이 팩 (Aura 랩) |
|--|--|--|
| 제품 | 매니지드 Context Layer (knowledge + memory collections) | OSS **그래프 엔진** `graph-node` / `graph-indexer` |
| SoR | Hydra 클라우드 | **Aura RustFS** 버킷 `aura-hydradb` |
| API | `https://api.hydradb.com` · SDK · `hydradb_query` | Bolt / HTTPS OpenCypher · 랩 **MCP bridge** |
| MCP | `@hydradb/mcp` → 클라우드 API | Node bridge `graph_query` → graph-node (이미지에 `hydradb-mcp` 없음) |
| Aura 메모리 | 해당 없음 | `aura.rpc.memory.recall` **유지** (비대체) |

클라우드 Quickstart(API key · ingest · connectors · Typhon/Minion)는 **이 팩 범위 밖**.  
이 팩은 오브젝트 스토어 네이티브 그래프 + Cypher MCP만 Aura에 붙인다.

## 언제

- 문서·결정·소유권 등 **관계 순회**가 벡터 유사도만으로 부족한 테넌트 지식.
- 클러스터에 RustFS가 있고, ns `hydradb`에 참고 설치를 둘 수 있을 때.

## 권장 MCP

- **랩 기본:** [`../install/mcp-bridge/`](../install/mcp-bridge/) — Streamable HTTP · tool `graph_query` · Service `hydradb-mcp.hydradb.svc.cluster.local`.
- **후속:** 업스트림 `hydradb-mcp` 바이너리가 이미지에 포함되면 [`../install/mcp-deployment.example.yaml`](../install/mcp-deployment.example.yaml)으로 교체 검토.
- **금지(이 팩):** npm `@hydradb/mcp` → `api.hydradb.com` (RustFS SoR와 무관).

## 그래프 적재 (참고)

- **얇은 sink:** [`../install/unwind-bulk-load/`](../install/unwind-bulk-load/) — JSONL nodes→edges `UNWIND` 배치(≤1024). 노드/엣지 **스칼라 속성** 지원. ETL/스케줄은 팩 밖.
- **벡터:** 셀프호스트 그래프에 float[] embedding **불가** — 벡터는 Aura memory 등 별도 SoR, 그래프에는 `embedding_ref` 문자열만.
- **비범위:** `falkor-dump-import`(FalkorDB dump 이사) · 클라우드 `/context/ingest` · `hydradb graph load`.
