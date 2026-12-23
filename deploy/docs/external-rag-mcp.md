# 외부 RAG MCP (다중 · 옵트인)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #9 · #12 · §6.3 · §9.1.  
격리: [`mcp-bundle-isolation.md`](mcp-bundle-isolation.md) · Streamable HTTP: [`mcp-streamable-http.md`](mcp-streamable-http.md).  
카탈로그: [`../../external_rags/`](../../external_rags/).

**이 문서 범위:** 외부 RAG를 Aura에 붙이는 **플랫폼 계약** — 다중 MCP 등록 · egress 호스트 교집합 · 내부 메모리와의 경계 · `external_rags/<name>/{docs,install,register}` 레이아웃.

**Non-goals:** RAG 엔진을 `deploy/k8s/`·`apply-product.sh`에 편입 · `svc-memory`/`aura.rpc.memory.recall` 대체 · RAG 종류별 NATS subject·플랫폼 Deployment · 엔진 소스 벤더 · ELv2 엔진을 Aura SaaS로 재호스팅.

---

## 계약

1. **내부 메모리 ≠ 외부 RAG.** 턴 시작 inject는 `aura.rpc.memory.recall` 응답만 ([`agent-inject-contract.md`](agent-inject-contract.md)). 외부 RAG는 **온디맨드** `aura.rpc.mcp.tool` → Streamable HTTP MCP만.
2. **다중 RAG = 다중 MCP source.** 테넌트당 N개 `source_meta(kind=mcp)` + agent `cfg.tools` allowlist(`{ server, version, name }[]`). 종류별 플러그인 SDK·`rag_provider` 테이블 없음.
3. **설치는 팩 밖 SoR.** 엔진·인덱스·스토어는 테넌트/업스트림. Aura가 받는 산출물은 **HTTPS MCP URL** (+ 선택 `secrets_ref`).
4. **Egress.** 클러스터 안의 MCP는 `networkpolicy-mcp-targets.yaml`에 규칙이 있어야 닿는다. 클러스터 밖의 MCP는 443만 되고, 주소 등록제가 되면 등록한 주소만 된다([`mcp-bundle-isolation.md`](mcp-bundle-isolation.md)).

---

## `external_rags/` 레이아웃

```text
external_rags/<name>/
  docs/        # 팩 전용 (업스트림·라이선스). 이 문서(공통 계약)를 복사하지 않음
  install/     # 참고 설치 — apply-product · deploy/k8s 제품 경로 금지
  register/    # Aura MCP·agent tools·egress 호스트 샘플
```

| 경로 | 하는 일 | 하지 않는 일 |
|------|---------|--------------|
| `docs/` | 팩 개요·UPSTREAM | ARCHITECTURE 계약 복제 |
| `install/` | 테넌트/랩 참고 설치 | `apply-product` 연결 |
| `register/` | `register.example.json` · Admin 순서 | 엔진 Dockerfile 벤더 |
| `deploy/docs/external-rag-mcp.md` | 전 RAG 공통 계약 | 특정 Helm 상세 |
| `deploy/k8s/` | Aura 제품만 | RAG 엔진 |

팩은 **제품(엔진) 단위**로만 추가한다(예: `hydradb/`). 추상 `vector-generic` 자리 표시는 두지 않는다. 등록 경로는 제품과 무관하게 동일(다중 MCP).

---

## 등록 절차 (요약)

1. 테넌트/랩이 `install/`(또는 자체 SoR)로 MCP HTTPS 엔드포인트를 띄운다.
2. Admin `POST /v1/sources` — `kind=mcp`, `runtime=nodejs`|`python`, `entrypoint=aura:streamableHttp`, `config.transport=streamable_http`, `config.mcp_endpoint=https://…` ([`mcp-streamable-http.md`](mcp-streamable-http.md)). zip/`runtime=custom`/RAG별 Fission Function **금지** — 호출은 공유 `aura-mcp-invoke-rpc`(+py)만.
3. Agent `cfg.tools`에 `{ server, version, name }` 추가(해당 MCP의 tool 이름).
4. 클러스터 안의 MCP면 [`networkpolicy-mcp-targets.yaml`](../k8s/sandbox-egress/networkpolicy-mcp-targets.yaml)에 규칙을 더하고 `apply-sandbox-egress.sh`를 실행한다 — RAG가 여러 개면 규칙도 여러 개.

팩별 JSON 조각: `external_rags/<name>/register/`.

---

## Commands

```bash
bash deploy/scripts/check-mcp-bundle-isolation.sh
bash deploy/scripts/check-egress-block-verify.sh
node services/mcp-invoke/nodejs/egress-allowlist.selftest.js
```
