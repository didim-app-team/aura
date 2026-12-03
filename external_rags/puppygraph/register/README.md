# Aura 등록 (PuppyGraph · Developer 1-pod 랩)

전제: [`../install/`](../install/)로 PuppyGraph + MCP bridge(`puppygraph-mcp` Service)가 ns `puppygraph`에 떠 있음.

## 1. MCP tool 이름

랩 bridge([`../install/mcp-bridge/server.js`](../install/mcp-bridge/server.js)) 고정:

| name | 용도 |
|------|------|
| `puppygraph_query` | openCypher (`arguments.query`) → `POST /submitCypher` |

공식 stdio MCP의 setup/catalog 도구(25+)는 이 팩에 넣지 않는다 — 스키마·카탈로그는 UI/업스트림.

## 2. Fission Function alias

```bash
kubectl apply -f external_rags/puppygraph/register/function-rpc-puppygraph.yaml
```

`runtime=custom` · `function=aura-mcp-invoke-rpc-puppygraph` (접두사 `aura-mcp-invoke-rpc-`).

## 3. Admin 등록

1. `POST /v1/sources` — [`register.example.json`](register.example.json)의 `mcp_source` → activate.
2. Agent source `config.tools`에 `agent_tools_fragment` 추가(새 agent version 권장).
3. 랩 resolve stub(`AURA_RESOLVE_STUB_SOURCES` / CM `aura-resolve-stub-sources`)에도 동일 MCP·tools를 넣는다.

Bearer: `AURA_ADMIN_BEARER` (랩 기본 `ops-dev-token`).

## 4. Egress

테넌트 `mcpHosts`와 문서용 ConfigMap `aura-mcp-egress-hosts`에:

```text
puppygraph-mcp.puppygraph.svc.cluster.local
```

## 5. 검증 (Aura)

1. `aura.rpc.control.resolve` — `kind=mcp` `name=puppygraph-rag` `version=1` → `cfg.transport=streamable_http` · `mcp_endpoint` · `function=aura-mcp-invoke-rpc-puppygraph`.
2. Agent resolve → `cfg.tools`에 `puppygraph_query`@`puppygraph-rag`.
3. `aura.rpc.mcp.tool` — `server=puppygraph-rag` · `tool=puppygraph_query` · MATCH Cypher → `mode=streamable_http`.
4. 턴 inject는 여전히 `aura.rpc.memory.recall`만.

Streamable HTTP: [`deploy/docs/mcp-streamable-http.md`](../../../deploy/docs/mcp-streamable-http.md).
