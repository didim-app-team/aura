# mcp_invoke (내부 설계)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #2 · #10 · #11 · #12 · §3.2 · §3.3 · §4 · §7 · §8.  
일정: [ROADMAP.md](../../ROADMAP.md) **M3.5–M3.6**.  
와이어: [`deploy/docs/mcp-invoke-dual.md`](../../deploy/docs/mcp-invoke-dual.md) · [`deploy/docs/multi-env-followup.md`](../../deploy/docs/multi-env-followup.md) · 격리 [`deploy/docs/mcp-bundle-isolation.md`](../../deploy/docs/mcp-bundle-isolation.md) · egress [`deploy/docs/egress-block-verify.md`](../../deploy/docs/egress-block-verify.md) · 고위험 테넌트 [`deploy/docs/high-risk-tenant-nodepool.md`](../../deploy/docs/high-risk-tenant-nodepool.md) · 외부 RAG [`deploy/docs/external-rag-mcp.md`](../../deploy/docs/external-rag-mcp.md).  
패키징: [`deploy/docs/fission-node-archive.md`](../../deploy/docs/fission-node-archive.md) · [`deploy/docs/fission-python-archive.md`](../../deploy/docs/fission-python-archive.md).

**이 문서 범위:** `nodejs/`/`python/` · action=`list`\|`call` · task-bridge async · rpc-bridge sync · runtime 매핑.  
**Non-goals:** custom-env · full MCP initialize 서버 · CNI FQDN 라이브.

---

## 경계

| 항목 | 값 |
|------|-----|
| 역할 | MCP list/call: resolve → factory / Streamable HTTP |
| async | `aura.tasks.mcp.invoke` → `aura.events.mcp.invoke.done` / `aura.events.mcp.invoke.error` · **task-bridge** (MQT 폐기) |
| sync | `aura.rpc.mcp.tool` · **nats-rpc-bridge** → runtime→`aura-mcp-invoke-rpc` \| `-py` · **poolmgr** Warm (`aura-*-sync` poolsize ≥ 2) |
| Functions | nodejs: `aura-mcp-invoke` / `aura-mcp-invoke-rpc` · python: `*-py` |
| 패키징 | archive · `nodejs/` + `python/` |
| PG | **금지** |

---

## 레이아웃

| 경로 | 역할 |
|------|------|
| `DESIGN.md` | 공통 계약 |
| `nodejs/` | handler · streamable-http · factory |
| `python/` | 패리티 handler · pytest |
| `testdata/` | 공유 JSON (`mcp_identifiers_only` · `mcp_bundle`) |

Streamable HTTP: [`deploy/docs/mcp-streamable-http.md`](../../deploy/docs/mcp-streamable-http.md) · `nodejs/streamable-http.js`.

---

## 코드·cfg 갈래

resolve 한 번에 `source`(`entrypoint`·`bundle_uri`·`checksum`·`sig_uri`)와 `cfg`가 온다. 브리지와 Fission Router는 Function 이름만 고른다. 외부 URL은 Function 안에서만 연다. Function 내부 resolve deps: `nats` 패키지 있으면 `aura.rpc.control.resolve` RR · 없으면 HTTP `AURA_CONTROL_RESOLVE_URL`(기본 `aura-control-resolve…/rpc`)(NATS 연결 실패 시에도 HTTP).

| 순서 | 조건 | 결과 |
|------|------|------|
| 1 | `cfg.mcp_endpoint` 또는 `transport=streamable_http` | JSON-RPC `tools/list`·`tools/call`. 제3자 서버 |
| 2 | `entrypoint`가 `module.path:attr` | `sig_uri` 없음 → `bundle_untrusted`. checksum 불일치 → `bundle_checksum_mismatch`. 맞으면 secrets 준비 후 `factory(cfg, secrets)`의 `listTools`/`runTool`. **resolve에 `inputs`가 있으면** `select-inputs`(호출자 바인딩 → 관리자 값 · `inputs_required`/`secrets_personal_unresolved` 오류에 `inputs` 목록) — [`bundle-inputs-user-secrets.md`](../../deploy/docs/bundle-inputs-user-secrets.md) §4.2. 없으면(레거시) `secrets_ref` materialize([`../secrets-resolver/`](../secrets-resolver/) · `k8s:secret/<name>`). 프로세스 캐시는 TTL≤60s + Core 구독 `aura.events.control.secrets.rotated` |
| 3 | 테스트가 `listTools`/`runTool`을 주입 | 그 함수 |
| 4 | 그 외 | `mcp_backend_missing` |

기본 `loadBundle`은 [`services/object-store/DESIGN.md`](../object-store/DESIGN.md)의 Pod LRU다. 미스가 `aura-content` `GetObject`다. 테스트가 `loadBundle`을 넘기면 캐시와 GetObject를 타지 않는다. sha256 대조는 `sha256:` + hex이며 activate와 같다. 커스텀 이미지 빌드·gVisor 설치·서명 알고리즘 검증은 하지 않는다. **외부 RAG / Streamable HTTP**는 `entrypoint=aura:streamableHttp` + 공유 Function(`aura-mcp-invoke-rpc`) — `runtime=custom`·RAG별 Function alias 금지([`external-rag-mcp.md`](../../deploy/docs/external-rag-mcp.md)). BYO container executor만 `runtime=custom`.

---

## 승인 증명 검증 (HITL 2차)

설계 정본: [`deploy/docs/hitl-approval.md`](../../deploy/docs/hitl-approval.md) §5 · 계약 §1 #22.

`action=call`에서 자신의 resolve 응답 `tool_policies`로 유효 모드를 판정한다(에이전트 조임은 모름 — 1차 게이트 몫).

| 모드 | 동작 |
|------|------|
| `auto` | 기존 경로 |
| `deny` | `tool_denied_by_policy` |
| `required` | 요청 `approval` 검증: Ed25519 서명·`kid`(공개키 ConfigMap) · `exp` · `tid`/`server`/`version`/`tool` 일치 · **실제 `args`의 JCS SHA-256 = `args_sha256`** · `jti` 파드 로컬 미사용. 실패 시 `approval_required`/`approval_invalid` + `aura.events.mcp.tool.approval_denied` |
| 정책 `unavailable` | `approval_policy_unavailable` (fail-closed) |

검증은 factory·Streamable HTTP 호출 **이전**에 한다. 비밀키를 두지 않는다(테넌트 factory가 같은 프로세스). 공용 구현은 [`services/hitl/`](../hitl/)이다. `shadow`에서는 막지 않고 보고만 한다. `agent_invoke`가 이미 보고한 호출은 이벤트 id(`hitl_event_id`)가 같아 하나만 남는다. 이벤트 발행에 `nats`가 필요해 Node archive도 deps를 포함한다(`BUILD_INSTALL_DEPS` 기본 1); 따라서 resolve도 NATS RR이 기본이고 NATS가 없을 때만 HTTP다. PG 금지는 그대로다.

---

## Commands

```bash
bash deploy/scripts/check-mcp-invoke-dual.sh
bash deploy/scripts/check-mcp-streamable-http.sh
bash deploy/scripts/check-secrets-k8s-ref.sh
bash deploy/scripts/check-python-env-parity.sh
bash deploy/scripts/build-mcp-invoke-archive.sh
bash deploy/scripts/build-mcp-invoke-python-archive.sh
kubectl apply -k deploy/k8s/mcp-input-secrets   # ns aura-mcp-secrets + 리더 SA(GET) 토큰 Secret
bash deploy/scripts/check-bundle-inputs.sh       # inputs 선택 · 바인딩 · UI 게이트
node services/mcp-invoke/nodejs/handler.selftest.js
node services/mcp-invoke/nodejs/streamable-http.selftest.js
node services/mcp-invoke/nodejs/approval.selftest.js   # 승인 증명 2차 검증
# aura-mcp-invoke-orch (rs/) removed — SoR = Node/Python Function
```
