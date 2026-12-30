# svc-control (내부 설계)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #6 · #11 · §2 · §3.3 · §6.1 · §9.2.  
일정: [ROADMAP.md](../../ROADMAP.md) M3 resolve/브리지 · **M6 관리 HTTP + Pooler SELECT + audit**.  
스키마·wire: [`deploy/docs/svc-control-resolve.md`](../../deploy/docs/svc-control-resolve.md) · DDL [`deploy/sql/control_meta.sql`](../../deploy/sql/control_meta.sql) (apply ensure) · 랩 wipe [`init-control-meta.sh`](../../deploy/scripts/init-control-meta.sh).
관리 UI: [`deploy/docs/admin-ui.md`](../../deploy/docs/admin-ui.md) · MVP [`admin-ui-mvp.md`](../../deploy/docs/admin-ui-mvp.md).  
브리지 Warm: [`deploy/docs/control-resolve-bridge.md`](../../deploy/docs/control-resolve-bridge.md) · [`deploy/k8s/control-resolve/`](../../deploy/k8s/control-resolve/).  
§9.2: [`deploy/docs/nats-mtls-secrets.md`](../../deploy/docs/nats-mtls-secrets.md).

**이 문서 범위:** 컨트롤 메타 쓰기 · resolve 읽기 · sync **Deployment** · **관리 HTTP** · **Pooler SELECT lookup** · **control_audit** · 시크릿 마스킹·TTL≤60s·NATS mTLS 가드.  
NATS 구독은 공용 [`../nats-rpc-bridge/DESIGN.md`](../nats-rpc-bridge/DESIGN.md) (replicas≥2 → Service HTTP).  
하드코드 런북: [`deploy/docs/memory-control-hardcode.md`](../../deploy/docs/memory-control-hardcode.md).  
ACL 평가: [`src/acl.rs`](src/acl.rs) · DDL [`deploy/sql/control_acl.sql`](../../deploy/sql/control_acl.sql) · 계약 [`chat-identity-acl.md`](../../deploy/docs/chat-identity-acl.md).  
**Non-goals:** 시크릿 스토어 본구현 · live cert/Garage/Pooler **CI 필수** · memory live sqlx(형제 후속) · MessageQueueTrigger · 서비스별 `*-rr` · Gateway/control OIDC 클라이언트.

---

## 경계

| 항목 | 값 |
|------|-----|
| 유일 쓰기 | `svc-control`만 `source_meta`/`user_meta`/`control_audit` INSERT·status 전이 |
| 런타임 | resolve Deployment는 **read**만 (`aura.rpc.control.resolve`) |
| PG | **CloudNativePG Pooler** `aura-pg-pooler` · `set_config('app.tenant_id', $1, true)` 매 트랜잭션 |
| 관리 HTTP | `aura-control-admin` replicas≥2 · Bearer ops · `X-Aura-Tenant-Id` |
| 이미지 | `aura/control-admin:local` · `aura/control-resolve:local` · Rust distroless · `dev.orbstack.icon` |
| Rust | `aura-control` · resolve wire + admin parity · `parity_tests.rs` · **`pooler_select`**(SELECT SQL · RecordingClient) · **`sqlx_pooler`** + `pg_dsn`(Pooler host 가드) · bin: DSN 있으면 sqlx / 없으면 StubPooler |
| Admin live | **Node** `admin-entrypoint.js` · Pooler DSN · RustFS `getObject`/`presignPut`(SigV4) · image `aura/control-admin:local` · Rust admin HTTP live sqlx/S3=후속 |
| 금지 | 세션 GUC · resolve 파드→PG 직접(lookup inject만) · plaintext 시크릿 · invoke에 번들/config · RPC에 MQT · 콘텐츠 컬럼 UPDATE |

---

## Resolve 헬퍼

| 파일 | 역할 |
|------|------|
| `src/lib.rs` | `validate_resolve_request` · `merge_configs` · `build_resolve_response` · `resolve_with_pooler` |
| `src/pooler_select.rs` | Node `pooler-lookup.js` SELECT 패리티 · GUC+`source_meta`/`user_meta` · RecordingClient |
| `src/pg_dsn.rs` · `src/sqlx_pooler.rs` | `AURA_DATABASE_*` Pooler DSN · sqlx tx(GUC+SELECT) · host=`aura-pg-pooler*` |
| `src/bin/aura-control-resolve.rs` | sync HTTP RPC (`/rpc`) · live sqlx DSN · lab StubPooler / `AURA_RESOLVE_STUB_*` |
| `admin-entrypoint.js` · `admin-http.js` · `admin-server.js` | **live** `aura-control-admin` (Pooler+RustFS) |
| `src/main.rs` | Rust admin stub (parity) · live cutover=후속 |
| `tenant-tx.js` | `withTenantTx` — 트랜잭션 하나 = 연결 하나. 풀을 받으면 연결을 빌려 끝까지 쓰고 반납, ROLLBACK 실패·끊긴 연결은 폐기. 콜백 안에서는 받은 client만 쓰고 `withTenantTx`를 다시 부르지 않는다(연결 2개 점유 → 서로 대기). 연결 대기는 최대 10초(`admin-entrypoint.js`) |
| `crates/aura-tenant-tx` | `SET_TENANT_GUC_SQL` — `set_config(..., true)` only |
| `crates/aura-otel` | `mask_secrets` |

`cfg` = 1-depth section merge, user wins. 응답에 `secrets` 객체 없음.

---

## Resolve Deployment (sync · via 공용 NATS 브리지 → Service HTTP)

| 항목 | 값 |
|------|-----|
| subject | `aura.rpc.control.resolve` |
| NATS | `aura-nats-rpc-bridge` · queue `aura-rpc-bridge` |
| Target | Deployment+Service `aura-control-resolve` · lab `replicas: 1` (HA ≥2) · ns `aura` |
| lookup | injectable · 생산=`createPoolerLookup` |
| 금지 | MessageQueueTrigger · JetStream lag · 서비스별 `*-rr` · Fission Function |

---

## 관리 HTTP (내부)

| 규칙 | 내용 |
|------|------|
| INSERT | `status=pending` |
| activate | nodejs/python zip: Garage GetObject → sha256 == row.checksum → `pending→active`. **custom** / **`aura:createAgent`** / **`aura:a2a`** / **`aura:streamableHttp`**: Garage 스킵 · 마커만 확인 → `pending→active` + audit |
| custom create | `function`=Router 이름(접두사 allowlist) · `entrypoint` NULL · `bundle_uri`/`checksum` 서버 마커 · 업로드 금지 · **외부 RAG Deployment에 쓰지 말 것** |
| createAgent create | `entrypoint=aura:createAgent` · agent only · `platform://createAgent/…` 마커 · 업로드 금지 |
| a2a create | `entrypoint=aura:a2a` · agent only · `config.a2a_endpoint` 필수 · `function` NULL · `platform://a2a/…` 마커 · 업로드 금지 · 호출=공유 `agent_invoke` ([`agent-a2a.md`](../../deploy/docs/agent-a2a.md)) |
| streamableHttp create | `entrypoint=aura:streamableHttp` · mcp only · `config.mcp_endpoint` 필수 · `runtime=nodejs|python` · `function` NULL · `platform://streamable-http/…` 마커 · 업로드 금지 · 호출=공유 `aura-mcp-invoke-rpc` |
| bundle download | `GET …/sources/{id}/bundle` · s3 only · custom/`platform://` 거부 · base64 ≤8MiB · audit |
| retire | `active→retired` + `reason` + audit |
| overlays | `user_meta` 헤더 + `user_meta_items` · PUT upsert · DELETE+reason · audit ([`bundle-inputs-user-secrets.md`](../../deploy/docs/bundle-inputs-user-secrets.md) §9) |
| secrets | `GET /v1/secrets` 이름·키 메타 · `PUT /v1/secrets/{name}` write-only · injectable `secretsStore`(live=K8s) · audit `secret.upsert` · 성공 쓰기/`/v1/me/secrets` 생성·로테이션·삭제 뒤 `aura.events.control.secrets.rotated` 발행(payload ref/id만 · `secrets-rotated.js`) |
| audit | `GET /v1/audit` · limit·cursor·`action`(optional) · RLS SELECT |
| favorites | `GET/PUT/DELETE /v1/favorites` · `control_favorites` · principal 스코프([`chat-favorites.md`](../../deploy/docs/chat-favorites.md)) |
| attachments | `POST /v1/attachments/presign` · `refs/` SigV4 PUT · 소유자 기록 `control_attachments`([`chat-attachments.md`](../../deploy/docs/chat-attachments.md)) |
| erasures | `GET/POST /v1/erasures` · `GET /v1/erasures/{id}` · `POST /v1/erasures/{id}/approve`·`/cancel` · ops만 · 승인은 `job_runs` 등록만(24시간 유예 · 삭제는 전부 작업자) · audit에는 `request_id`만([`compliance-erase.md`](../../deploy/docs/compliance-erase.md)) |
| feedback | `GET/PUT/DELETE /v1/feedback` · `control_chat_feedback` + audit([`chat-feedback.md`](../../deploy/docs/chat-feedback.md)) |
| tenants | `tenant_meta` ∪ DISTINCT · POST(`display_name`, `id?` 자동 UUID) · PATCH rename · PATCH `{capture_content: bool}`(원문 기록 opt-in · audit `tenant.capture_content` · [`agent-observability-phoenix.md`](../../deploy/docs/agent-observability-phoenix.md) §4) |
| 콘텐츠 | UPDATE 경로 없음 |
| 게시 후 수정 | `agent-versions.js` · `POST /v1/sources`의 `inherit_change` · `GET /v1/sources/:id?include=versions`. 계보별 advisory xact lock 안에서 교체를 한 TX로 처리하고, 수정본은 활성화하지 않는 `pending` 행([`chat-self-service.md`](../../deploy/docs/chat-self-service.md)). `parseChatStarter`가 일반 등록과 `inherit_change`의 `chat_starter`를 같은 규칙으로 검사 |
| Phase 2 quota | `GET/POST …/quotas` · live `quotaRpc`=`aura.rpc.gateway.quota`(NATS · `quota-rpc.js`) · injectable 테스트 · 한도 수정 금지 · **KV 직접 금지** |
| tool policies | `tool-policies.js` · `GET/PUT/DELETE /v1/tool-policies` · `control_tool_policies` · 쓰기는 ops(Admin)만 · Chat 유저는 `/v1/tool-policies/effective`·`/v1/mcp-tools` 조회만 · audit `tool_policy.put\|delete` ([`hitl-approval.md`](../../deploy/docs/hitl-approval.md) §3) |
| HITL 감사 | `hitl-audit.js` · JetStream durable `aura_control_hitl_audit`(`aura.events.agent.hitl.>` · `aura.events.mcp.tool.approval_denied`) → `control_audit`(`detail` JSONB · 이벤트 id 멱등) · ack는 INSERT 커밋 후 ([`hitl-approval.md`](../../deploy/docs/hitl-approval.md) §6) |
| evaluations | `GET /v1/evaluations/datasets` · `GET /v1/evaluations/metrics`(DeepEval 내장 클래스 이름과 한 줄 설명 전부) · `GET /v1/evaluations` · `POST /v1/evaluations` · Phoenix REST 프록시 · ns `aura` Job 생성 · HMAC `aura-eval` 토큰 mint · Job SA projected token은 Gateway가 TokenReview ([`agent-observability-phoenix.md`](../../deploy/docs/agent-observability-phoenix.md) §7) |

**resolve `tool_policies` (계획):** `kind=mcp` resolve는 호출 테넌트 TX ∪ platform TX의 정책을 합성(가장 엄격 · 같은 테넌트 안에서는 정확 버전 > 전 버전, 정확 도구 > `*`)해 도구별 유효 정책을 돌려준다. 조회 오류는 resolve 실패가 아니라 `tool_policies.status=unavailable`로 표시한다 — 소비자가 fail-closed. Rust `pooler_select`·Node `pooler-lookup.js` 패리티.

**resolve `capture_content`:** `kind=agent` done 응답에 호출자 테넌트의 `tenant_meta.capture_content`(bool)를 싣는다. 행 없음·조회 오류 = `false`. Rust `pooler_select`·`sqlx_pooler`만.

**resolve `source.ephemeral`:** active 행의 `source_meta.ephemeral`을 그대로 싣는다. invoke는 true이면 Chat History·memory capture를 생략한다.

---

## Commands

```bash
bash deploy/scripts/check-svc-control-resolve.sh
bash deploy/scripts/check-control-resolve-bridge.sh
bash deploy/scripts/check-memory-control-hardcode.sh
bash deploy/scripts/check-nats-mtls-secrets.sh
bash deploy/scripts/build-admin-images.sh
bash deploy/scripts/check-admin-ui.sh
bash deploy/scripts/check-admin-ui-mvp.sh
node services/control/tenant-tx.selftest.js         # 트랜잭션 하나 = 연결 하나
node services/control/bundle-upload.selftest.js     # 등록된 버전의 파일은 바뀌지 않는다
bash deploy/scripts/smoke-bundle-upload.sh          # 같은 테스트를 임시 PostgreSQL·RustFS로 (클러스터 미사용)
bash deploy/scripts/smoke-control-tenant-tx.sh      # 같은 테스트를 임시 PostgreSQL로 (클러스터 미사용)
node services/control/secrets-store.selftest.js
node services/control/secrets-rotated.selftest.js   # secrets.rotated payload (ref/id only)
node services/control/inputs-schema.selftest.js     # bundle inputs schema
node services/control/erasures.selftest.js          # 파기 계획·승인
node services/control/inputs-admin.selftest.js      # /v1/me/secrets · /v1/me/inputs
node services/control/bundle-scan.selftest.js       # 번들 정적 분석 (bundle-static-scan.md)
node services/control/bundle-identity.selftest.js   # name_taken (bundle-identity.md)
node services/control/retire-dependents.selftest.js # retire source_in_use (bundle-identity.md §6)
node services/control/resolve-bindings.selftest.js
node services/control/quota-rpc.selftest.js
node services/control/tool-policies.selftest.js    # 정책 합성 · CRUD
node services/control/hitl-audit.selftest.js       # 승인 이벤트 → control_audit
node services/control/evaluations.selftest.js      # Admin Evaluations · Job 생성
node services/control/favorites.selftest.js
node services/control/attachments.selftest.js
node services/control/feedback.selftest.js
node services/control/principal-hmac.selftest.js
node services/control/admin-http.selftest.js
bash deploy/scripts/check-chat-favorites.sh
bash deploy/scripts/check-chat-attachments.sh
bash deploy/scripts/check-chat-feedback.sh
node services/object-store/get-object.selftest.js
bash deploy/scripts/init-control-meta.sh   # lab wipe only — not part of apply-product
bash deploy/scripts/register-scaffold-bundles.sh
cargo test -p aura-control
docker build -f services/control/Dockerfile -t aura/control-admin:local .
docker build -f services/control/Dockerfile.resolve -t aura/control-resolve:local .
```
