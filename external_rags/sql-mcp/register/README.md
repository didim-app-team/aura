# Aura 등록 (sql-mcp · Release 바이너리 랩)

전제: [`../install/`](../install/)로 `sql-mcp` Service가 ns `sql-mcp`에 떠 있고, 시맨틱 메타가 등록돼 있음.

## 1. MCP tool 이름

업스트림 조회 툴(확인은 `tools/list`):

| name | 용도 |
|------|------|
| `search_columns` | 시맨틱 멤버 검색 |
| `sample_column` | dim/fact 샘플 |
| `execute_sql` | 시맨틱 SELECT 컴파일·실행 |
| `list_databases` | 타깃(database) 목록 |
| `list_tables` | cube 목록 |
| `describe_table` | cube 상세 |

메타 CRUD(`/api/meta`)는 MCP 툴이 아님 — 작성은 HTTP/UI.

## 2. 공유 `mcp_invoke` (Function alias 없음)

엔진은 Deployment Service만. Aura 호출은 제품 Function **`aura-mcp-invoke-rpc`**(runtime=`nodejs`)가 `cfg.mcp_endpoint`로 HTTP한다.  
RAG별 Fission Function · `runtime=custom` **금지**.

## 3. Admin 등록

1. `POST /v1/sources` — [`register.example.json`](register.example.json)의 `mcp_source` (`entrypoint=aura:streamableHttp` · zip 없음 · 서버 마커) → activate.
2. Agent `config.tools`에 `agent_tools_fragment` 추가(필요한 툴만 allowlist 가능).
3. 랩 resolve stub에도 동일 MCP·tools.

## 4. Egress

```text
sql-mcp.sql-mcp.svc.cluster.local
```

## 5. 검증 (Aura)

1. resolve `sql-mcp-rag`/`1` → `streamable_http` · `mcp_endpoint` …`/mcp` · `runtime=nodejs` · `function` NULL.
2. `aura.rpc.mcp.tool` — `search_columns` 또는 `execute_sql` (브리지 → 공유 `aura-mcp-invoke-rpc`).
3. 턴 inject는 `aura.rpc.memory.recall`만.

Streamable HTTP: [`deploy/docs/mcp-streamable-http.md`](../../../deploy/docs/mcp-streamable-http.md).
