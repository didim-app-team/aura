# sql-mcp 팩

DW **시맨틱 레이어** MCP (NL2SQL / cube·metric). Aura 턴 inject·`svc-memory`를 대체하지 않는다 — **온디맨드 MCP**만.

플랫폼 계약: [`deploy/docs/external-rag-mcp.md`](../../../deploy/docs/external-rag-mcp.md).  
업스트림 핀: [`UPSTREAM.md`](UPSTREAM.md).  
설치: [`../install/`](../install/).  
Aura 등록: [`../register/`](../register/).

## 무엇

- 에이전트가 `search_columns` / `sample_column` / `execute_sql`로 웨어하우스를 조회.
- `execute_sql`은 **시맨틱 SELECT만** (자유 물리 SQL 경로 없음).
- 물리 스키마 대신 table→view→cube→metric/segment 메타를 등록한 뒤 질의.

## 왜 external_rags

벡터/GraphRAG와 달리 **구조화 검색(시맨틱 SQL)** 이지만, Aura에는 동일하게 제3자 MCP source로만 붙는다. PuppyGraph(그래프)·HydraDB(오브젝트 그래프)와 병행 가능.

## Transport

| | 업스트림 | Aura 랩 |
|--|--|--|
| 기본 | `POST /mcp` 일반 HTTP JSON | 동일 URL을 `cfg.transport=streamable_http`로 등록 |
| stdio | `--stdio` (로컬 IDE) | Aura `mcp_endpoint`로 등록 금지 |
| 세션형 Streamable HTTP | 업스트림 취소 | 불필요(브리지 없음) |

업스트림 MCP Spec 표기는 `2026-07-28`, Aura 헤더 기본은 `2025-06-18` — `tools/call` JSON 경로 실측으로 확인.

## 언제

- 테이블이 많은 DW에서 에이전트에게 **큐브/메트릭 표면**만 노출하고 싶을 때.
- 테넌트가 Postgres(또는 업스트림 지원 엔진) DSN을 Secret으로 줄 수 있을 때.
