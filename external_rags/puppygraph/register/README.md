# Aura 등록 (PuppyGraph · Developer 랩)

전제: [`../install/`](../install/)로 PuppyGraph + MCP bridge(`puppygraph-mcp` Service)가 ns `puppygraph`에 떠 있음.

## 1. MCP tool 이름

랩 bridge 고정:

| name | 용도 |
|------|------|
| `puppygraph_query` | openCypher (`arguments.query`) |

stdio `@puppygraph/mcp-server`를 `mcp_endpoint`로 등록하지 말 것.

## 2. 공유 `mcp_invoke` (Function alias 없음)

엔진/bridge는 Deployment Service만. Aura 호출은 제품 Function **`aura-mcp-invoke-rpc`**(runtime=`nodejs`)가 `cfg.mcp_endpoint`로 HTTP한다.  
RAG별 Fission Function · `runtime=custom` **금지**.

## 3. Admin 등록

1. `POST /v1/sources` — [`register.example.json`](register.example.json)의 `mcp_source` (`entrypoint=aura:streamableHttp`) → activate.
2. Agent `config.tools`에 `agent_tools_fragment` 추가.
3. 랩 resolve stub에도 동일 MCP·tools.

Bearer: `AURA_ADMIN_BEARER` (랩 기본 `ops-dev-token`).

## 4. Egress

```text
puppygraph-mcp.puppygraph.svc.cluster.local
```

## 5. 검증 (Aura)

1. `aura.rpc.control.resolve` — `kind=mcp` `name=puppygraph-rag` `version=1` → `cfg.transport=streamable_http` · `mcp_endpoint` · `runtime=nodejs` · `function` NULL.
2. `aura.rpc.mcp.tool` — `server=puppygraph-rag` · `tool=puppygraph_query` · MATCH Cypher → `mode=streamable_http`.
3. 턴 inject는 `aura.rpc.memory.recall`만.

Streamable HTTP: [`deploy/docs/mcp-streamable-http.md`](../../../deploy/docs/mcp-streamable-http.md).
