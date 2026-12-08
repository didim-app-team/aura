# external_rags

외부 RAG **통합 팩 카탈로그**. 플랫폼 계약 정본: [`deploy/docs/external-rag-mcp.md`](../deploy/docs/external-rag-mcp.md).

## 규칙

- 팩 경로: `external_rags/<name>/{docs,install,register}/`
- **제품(엔진)별로** 디렉터리를 둔다 — 추상 `vector-generic` 같은 자리 표시 팩은 두지 않는다.
- **내부 메모리**(`aura.rpc.memory.recall`)를 대체하지 않는다 — 온디맨드 MCP만.
- **`install/`은 참고 설치** — `deploy/k8s/`·`apply-product.sh`에 넣지 않는다.
- 엔진 소스·제품 GHCR 재게시를 이 트리에 두지 않는다.
- `scaffolds/`(테넌트 번들 코드)와 용도를 섞지 않는다.

## 팩

| 이름 | 요약 |
|------|------|
| [`hydradb/`](hydradb/) | GraphRAG — OSS graph-node on **Aura RustFS** (`aura-hydradb`) + lab MCP bridge (`graph_query`) → Aura 등록 |
| [`puppygraph/`](puppygraph/) | GraphRAG — **Developer 1-pod** zero-ETL (`puppygraph/puppygraph`) + lab MCP bridge (`puppygraph_query` → `/submitCypher`) → Aura 등록 |
| [`sql-mcp/`](sql-mcp/) | Semantic SQL / NL2SQL — Release **`current`** linux binary (`aarch64`·`x86_64`) 1-pod + `allowed_hosts` + `POST /mcp` (`execute_sql` …) → Aura 등록 |

벡터/하이브리드 chunk RAG 등은 채택 제품이 정해질 때 `external_rags/<product>/`로 추가한다.
