# sql-mcp 1-pod install checklist

- [ ] amd64 노드 · ns `sql-mcp` 생성 가능 · GitHub Releases egress OK
- [ ] `SQL_MCP_TARGET_DW_URL` 설정 후 `bash external_rags/sql-mcp/install/apply-engine.sh`
- [ ] Binary SHA = [`../docs/UPSTREAM.md`](../docs/UPSTREAM.md) 핀 · `replicas=1`
- [ ] `GET /health` → `{"ok":true}`
- [ ] `POST /mcp` `tools/list`에 `execute_sql` / `search_columns` 등 존재
- [ ] `/api/meta`로 cube 등 시맨틱 문서 등록 (또는 UI)
- [ ] `node …/register/register.selftest.js` PASS
- [ ] Aura Admin MCP 등록(`sql-mcp-rag`) + agent tools + egress ([`../register/`](../register/))
- [ ] Fission `aura-mcp-invoke-rpc-sql-mcp` + resolve stub · `aura.rpc.mcp.tool` PASS
- [ ] 턴 inject는 여전히 `aura.rpc.memory.recall`만
- [ ] stdio `--stdio`를 Aura `mcp_endpoint`로 등록하지 않음
