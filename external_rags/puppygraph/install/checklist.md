# PuppyGraph Developer 1-pod install checklist

- [ ] 노드 RAM ≥8Gi · ns `puppygraph` 생성 가능
- [ ] `PUPPYGRAPH_PASSWORD` 설정 후 `bash external_rags/puppygraph/install/apply-engine.sh`
- [ ] Image tag = [`../docs/UPSTREAM.md`](../docs/UPSTREAM.md) 핀 (`1.21.0`) · `replicas=1`
- [ ] `GET /readyz` OK
- [ ] 스키마/카탈로그 구성(데이터소스 ≤2) · 샘플 Cypher `/submitCypher` PASS
- [ ] `node …/mcp-bridge/server.selftest.js` PASS
- [ ] [`apply-mcp-bridge.sh`](apply-mcp-bridge.sh) · `/health` OK · tool=`puppygraph_query`
- [ ] Aura Admin MCP 등록(`puppygraph-rag`) + agent tools + egress host ([`../register/`](../register/))
- [ ] Fission `aura-mcp-invoke-rpc-puppygraph` + resolve stub · `aura.rpc.mcp.tool` PASS
- [ ] 턴 inject는 여전히 `aura.rpc.memory.recall`만 (PuppyGraph로 대체하지 않음)
- [ ] Developer = 랩/non-prod 전제 · Enterprise 승격은 팩 밖
