# Aura 등록 (HydraDB · RustFS 랩)

전제: [`../install/`](../install/)로 graph-node + MCP bridge(`hydradb-mcp` Service)가 ns `hydradb`에 떠 있음.

## 1. MCP tool 이름

랩 bridge([`../install/mcp-bridge/server.js`](../install/mcp-bridge/server.js)) 고정:

| name | 용도 |
|------|------|
| `graph_query` | OpenCypher (`arguments.query`) |

클라우드 `@hydradb/mcp`의 `hydradb_query` / `hydradb_graph_query`를 이 팩에 넣지 말 것.

## 2. 공유 `mcp_invoke` (Function alias 없음)

엔진/bridge는 Deployment Service만. Aura 호출은 제품 Function **`aura-mcp-invoke-rpc`**(runtime=`nodejs`)가 `cfg.mcp_endpoint`로 HTTP한다.  
RAG별 Fission Function · `runtime=custom` **금지**.

## 3. Admin 등록

1. `POST /v1/sources` — [`register.example.json`](register.example.json)의 `mcp_source` (`entrypoint=aura:streamableHttp`) → activate.
2. Agent source `config.tools`에 `agent_tools_fragment` 추가(새 agent version 권장).
3. 랩 resolve stub(`AURA_RESOLVE_STUB_SOURCES` / CM `aura-resolve-stub-sources`)에도 동일 MCP·tools를 넣는다 — lab resolve는 stub 우선.

Bearer: `AURA_ADMIN_BEARER` (랩 기본 `ops-dev-token`).

## 4. Egress

`deploy/k8s/sandbox-egress/networkpolicy-mcp-targets.yaml`에 아래 대상의 규칙(네임스페이스 + 파드 라벨 + 파드 포트)을 더하고 `apply-sandbox-egress.sh`를 실행한다:

```text
hydradb-mcp.hydradb.svc.cluster.local
```

## 5. 검증 (Aura)

1. `aura.rpc.control.resolve` — `kind=mcp` `name=hydradb-rag` `version=1` → `cfg.transport=streamable_http` · `mcp_endpoint` · `runtime=nodejs` · `function` NULL.
2. Agent resolve `research-agent` / `1-nodejs` → `cfg.tools`에 `graph_query`@`hydradb-rag`.
3. `aura.rpc.mcp.tool` — `server=hydradb-rag` · `tool=graph_query` · MATCH Cypher → `mode=streamable_http` · rows.
4. 턴 inject는 여전히 `aura.rpc.memory.recall`만.

Streamable HTTP: [`deploy/docs/mcp-streamable-http.md`](../../../deploy/docs/mcp-streamable-http.md).
