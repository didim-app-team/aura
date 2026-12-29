# 관리 UI (ops-only · M6 → M6.1)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #1·#6·#11 · §2 · §2.2 · §6.1.1 · §8 · §9.2.  
일정: [ROADMAP.md](../../ROADMAP.md) M6 · **M6.1**.  
DDL: [`../sql/control_meta.sql`](../sql/control_meta.sql).  
resolve wire: [`svc-control-resolve.md`](svc-control-resolve.md).  
내부: [`../../services/control/DESIGN.md`](../../services/control/DESIGN.md) · [`../../services/admin-ui/DESIGN.md`](../../services/admin-ui/DESIGN.md).  
1차 MVP 스냅샷: [`admin-ui-mvp.md`](admin-ui-mvp.md) (역사 참조 · 정본은 이 문서).

**이 문서 범위:** 플랫폼 ops Admin UI · 관리 대상 인벤토리 · PG SoR vs NATS KV · React 스택 · `svc-control` 관리 HTTP · 번들 presign/activate · Tenant picker · `control_audit` · Phase 2 quota 경로.  
**Non-goals:** 테넌트 admin SSO/OIDC · 과금 SPA · DLQ/PITR/erase 콘솔 · **Chat UI 기능/탭**(대화면은 [`chat-ui.md`](chat-ui.md) · nginx가 `/chat/` static만 합류할 수 있음 — **≠ Admin Chat feature**) · Gateway 대화면 · memory TTL/HNSW Admin 쓰기 · control-admin의 KV 직접 접속 · Admin UI→Gateway HTTP · quota **한도** 수정 UI.  
ACL CRUD: [`admin-acl-crud.md`](admin-acl-crud.md).

---

## 저장소 경계

| 계층 | 역할 | Admin UI |
|------|------|----------|
| **PostgreSQL** (`tenant_meta` / `source_meta` / `user_meta` / `control_audit`) | Durable SoR · RLS · audit | 쓰기·읽기 정본. `aura-control-admin` HTTP만 |
| **NATS JetStream KV** (`quota.{tenant_id}`) | Gateway 공유 런타임 상태. **KV get/CAS/reset = Gateway만** | SoR 아님. Phase 2: UI→control-admin HTTP→`aura.rpc.gateway.quota`→Gateway→KV |
| **프로세스 캐시** (`secrets-cache` TTL≤60s) | `secrets_ref` 가속 | UI 비대상 · plaintext 금지 |
| **스트림·env·하드코드 정책** | retention / TTL / inject 예산 등 | 인벤토리만 · UI 쓰기 금지 |

**컨트롤 설정을 KV에 두지 않는다. control-admin이 KV를 열지 않는다.**

### Phase 2 quota read/reset

```text
Admin UI
  → HTTP  GET /v1/quotas/{tenant_id}  |  POST /v1/quotas/{tenant_id}/reset
aura-control-admin (quotaRpc · NATS_URL)
  → NATS Core RR  aura.rpc.gateway.quota
aura-nats-rpc-bridge (queue aura-rpc-bridge)
  → POST http://aura-gateway…:8080/rpc
Gateway TenantRateLimiter.peek|reset
  → JetStream KV `aura_quota` key quota.{tenant_id}  (닿지 못하면 503 quota_unavailable)
```

---

## 관리 대상 인벤토리

NATS **subject 자체는 관리 대상이 아님**. 관리하는 것은 subject로 흘러가는 메타·상태·정책 값.

### Phase 1 (구현)

| 리소스 | 필드/동작 | 저장 |
|--------|-----------|------|
| `tenant_meta` | `id` + `display_name` · create/rename | PG |
| Tenant picker | `tenant_meta` ∪ `DISTINCT` ∪ UUID 입력 | PG |
| `source_meta` | kind/name/version/runtime/entrypoint/bundle/checksum/config · pending→active→retired | PG |
| Bundles | presign → Garage PUT → activate 서버 sha256 | Garage + PG |
| `user_meta` overlays | 헤더(`visibility`·`owner_principal`·`group_id`) + 키별 값·시크릿 참조 `user_meta_items` · [`bundle-inputs-user-secrets.md`](bundle-inputs-user-secrets.md) §9 | PG |
| `control_audit` | activate/retire/overlay append · **GET `/v1/audit`** | PG |
| ACL | principals/groups/members · agent visibility · MCP grants | PG (`control_acl.sql`) · [`admin-acl-crud.md`](admin-acl-crud.md) |
| Evaluations | 실험 목록·진도를 위에, 그 아래 새 실험 시작. Phoenix 데이터셋·메트릭 선택(DeepEval 내장 전부 · 이름 아래 한 줄 설명 · 추가 클래스 이름 · custom GEval). 테넌트는 헤더 picker. Phoenix UI 딥링크 없음 | Phoenix REST + ns `aura` Job · [`agent-observability-phoenix.md`](agent-observability-phoenix.md) §7 |

### Phase 2+ 카탈로그 (문서만)

| 영역 | 예 | 저장 | UI |
|------|----|------|-----|
| Gateway Fair Queue | `quota.{tenant_id}` 조회·리셋 | KV=Gateway 단독 · 한도는 코드→PG `tenant_plan` 후보 | 읽기+리셋 (**한도 수정 UI = ROADMAP M6.2 `[~]` 범위 밖**) |
| LLM Gateway | RL · Fallback · usage | 코드/주입 → 정책 PG 후보 | 읽기 우선 |
| Memory 정책 | TTL 14d/24mo/12mo · embed pin · graph · inject 2048 | 문서/env | 쓰기 금지 |
| Streams | `AURA_*` retention · MaxDeliver | `ensure-streams.sh` | 읽기/런북 |
| Compliance/DLQ/PITR | erase · Replay | 태스크/CLI | 별 콘솔 |

---

## 경계 (런타임)

| 경로 | 규칙 |
|------|------|
| 쓰기 | Admin UI → **`aura-control-admin` HTTP** → Pooler (`set_config(..., true)`) · Garage |
| 런타임 읽기 | Function → **`aura.rpc.control.resolve`** (NATS) → Pooler SELECT — UI가 resolve subject를 쓰지 않음 |
| 인가 | Bearer **ops-only** · `X-Aura-Tenant-Id` 필수(tenants·healthz 제외) |
| 시크릿 | `secrets_ref`만 · plaintext 금지 · `maskSecrets` |

---

## `source_meta` 상태 머신

| 규칙 | 내용 |
|------|------|
| 콘텐츠 불변 | `entrypoint`/`function`/`bundle_uri`/`checksum`/`sig_uri`/`config`/`runtime`/`kind`/`name`/`version` — INSERT 후 UPDATE 금지 · 변경=새 version |
| status 예외 | `pending → active` (activate) · `active → retired` (retire) 만 |
| INSERT | 항상 `status=pending` |
| resolve | `status=active` 만 성공 |
| config | `runtime`/`function` 키 금지 |

---

## 관리 HTTP

Deployment `aura-control-admin` · ns `aura` · replicas≥2.  
이미지 클러스터 핀 `ghcr.io/didim-app-team/aura-control-admin:sha-*` · `aura-admin-ui:sha-*` · 로컬 빌드 `aura/control-admin:local` · `aura/admin-ui:local` (`deploy/scripts/build-admin-images.sh`). 앱 소스와 SPA `dist/`는 이미지에 굽는다.

| 메서드 | 경로 | 용도 |
|--------|------|------|
| `GET` | `/v1/tenants` | picker 목록 `{ id, display_name, capture_content }` (`tenant_meta` ∪ DISTINCT) |
| `POST` | `/v1/tenants` | create/upsert · body `{ display_name, id? }` · **id 생략 시 서버 UUID 생성** · audit |
| `PATCH` | `/v1/tenants/{id}` | rename `display_name` 또는 `{ capture_content: bool }`(트레이스 원문 기록 opt-in · Tenant 화면 토글 · [`agent-observability-phoenix.md`](agent-observability-phoenix.md) §4) · audit |
| `GET` | `/v1/quotas/{tenant_id}` | Phase 2 조회 · live `aura.rpc.gateway.quota` · 한도 수정 금지 |
| `POST` | `/v1/quotas/{tenant_id}/reset` | Phase 2 리셋 · live RR · 한도 수정 금지 |
| `POST` | `/v1/bundles/presign` | `{ upload_url, upload_path?, bundle_uri, headers }` — 브라우저는 `upload_path`(nginx `/s3/` · [`chat-attachments.md`](chat-attachments.md) "브라우저 업로드 경로") |
| `POST` | `/v1/sources` | INSERT pending · UNIQUE 409 · 코드 번들의 `sig_uri`는 서버가 채움([`object-store/DESIGN.md`](../../services/object-store/DESIGN.md)) |
| `GET` | `/v1/sources` | 목록 |
| `GET` | `/v1/sources/{id}` | 단건(prefill·Sources 상세용 · config·entrypoint·function·inputs·secret_refs·egress_hosts 포함) |
| `GET` | `/v1/sources/{kind}/{name}` | 버전 타임라인 |
| `GET` | `/v1/sources/{id}/bundle` | nodejs/python 객체 다운로드(`content_base64` · `filename`=`{kind}-{name}-{version}.zip`) · custom 거부 · audit `source.bundle.download` |
| `POST` | `/v1/sources/{id}/activate` | Garage sha256 서버 대조 후 active |
| `POST` | `/v1/sources/{id}/retire` | body `reason` 필수 · 선택 `force: true` · active 에이전트가 그 버전을 고정하면 `409 source_in_use { dependents }` ([`bundle-identity.md`](bundle-identity.md) §6) |
| `PUT` | `/v1/sources/{id}/egress` | 외부 주소 목록 교체 · ops만 · audit `source.egress` ([`egress-registration.md`](egress-registration.md)) |
| `GET` · `POST` | `/v1/sources/{id}/scan` | 번들 정적 분석 결과 / 다시 검사(활성 번들 포함) · ops만 · audit `source.scan` ([`bundle-static-scan.md`](bundle-static-scan.md)) |
| `GET` | `/v1/bundle-scans` | 테넌트의 버전별 검사 요약 · ops만 |
| `GET` | `/v1/sources/{id}/overlays` | overlays |
| `PUT` | `/v1/sources/{id}/overlays/{principal_id}` | upsert |
| `DELETE` | `/v1/sources/{id}/overlays/{principal_id}` | `reason` 필수 |
| `GET` | `/v1/audit` | `control_audit` · `limit`·`cursor`·`action`(optional prefix/exact) · RLS |
| `GET` | `/v1/secrets` | managed K8s Secret **이름·키 메타만** · 값 없음 · [`secrets-k8s-ref.md`](secrets-k8s-ref.md) |
| `PUT` | `/v1/secrets/{name}` | write-only upsert · blank value=keep · audit `secret.upsert` · 응답에 값 없음 |
| ACL | `/v1/principals` · `/v1/groups` · `/v1/sources/{id}/acl` | [`admin-acl-crud.md`](admin-acl-crud.md) |
| `GET` | `/healthz` | ok |

### activate checksum (`nodejs` / `python`)

1. `POST /v1/bundles/presign` → 클라이언트 Garage PUT · 이미 있는 버전은 `409 version_exists`, 등록된 파일은 바뀌지 않는다([`bundle-identity.md`](bundle-identity.md) §2-5)  
2. `POST /v1/sources` — body checksum = 기대값 · `pending`  
3. `POST …/activate` — Garage `GetObject` → sha256 → 행 checksum 일치 시에만 `active`  
4. 불일치·부재·`status≠pending` → 거부(422/409)

### `runtime=custom` (container executor)

Package/zip/Garage 업로드 **없음**. Admin Bundles 폼도 file picker를 숨긴다.

| 필드 | 내용 |
|------|------|
| `function` | Fission Router Function 이름 (Gateway payload `function` SoT) · **`entrypoint`와 별도 컬럼** |
| `entrypoint` | custom에서는 **NULL** (zip factory 경로 아님) |
| prefix | `agent` → `aura-agent-invoke-…` · `mcp` → `aura-mcp-invoke-…` 또는 `aura-mcp-invoke-rpc-…` |
| `bundle_uri` / `checksum` | 클라이언트가 보내지 않음 · 서버가 `custom://fission-function/{function}` + 결정적 sha256 마커로 채움 |
| activate | Garage **미호출** · 마커 일치만 확인 후 `pending→active` |

### `entrypoint=aura:createAgent` (platform LLM)

agent + nodejs|python. Package/zip/Garage 업로드 **없음**(invoke도 GetObject 없음). Bundles 폼에서 file picker 숨김.

| 필드 | 내용 |
|------|------|
| `entrypoint` | `aura:createAgent` |
| `kind` | **agent only** (`mcp` → `createAgent_agent_only`) |
| `bundle_uri` / `checksum` | 서버 마커 `platform://createAgent/{kind}/{name}@{version}` + 결정적 sha256 |
| activate | Garage **미호출** · 마커 일치만 · download 거부 |

### `entrypoint=aura:a2a` (외부 A2A 에이전트)

Package/zip/Garage 업로드 **없음**. Bundles Entrypoint selector **agent** 전용 프리셋 · Config에 `a2a_endpoint` 시드. Agent Card(`a2a_card_url` 또는 endpoint origin `/.well-known/agent-card.json`)에서 JSONRPC URL을 채워 넣을 수 있다. 호출은 공유 `agent_invoke`([`agent-a2a.md`](agent-a2a.md)).

| 필드 | 내용 |
|------|------|
| `entrypoint` | `aura:a2a` |
| `kind` | **agent only** (`mcp` → `a2a_agent_only`) |
| `runtime` | `nodejs` 또는 `python` |
| `function` | **NULL** |
| `config` | **`a2a_endpoint` 필수** · 선택 `a2a_card_url` · `a2a_secrets_ref`는 `k8s:secret/…`만 |
| `bundle_uri` / `checksum` | 서버 마커 `platform://a2a/{name}@{version}` + 결정적 sha256 |
| activate | Garage **미호출** · 마커 일치만 · download 거부 |

### `entrypoint=aura:streamableHttp` (외부 MCP HTTP)

Package/zip/Garage 업로드 **없음**. Bundles Entrypoint selector **mcp** 전용 프리셋 · Config에 `transport`/`mcp_endpoint` 시드. 엔진은 테넌트 Deployment·Service; Aura는 공유 `aura-mcp-invoke-rpc`(+py)만. RAG별 Function alias · `runtime=custom` **금지**([`external-rag-mcp.md`](external-rag-mcp.md)).

| 필드 | 내용 |
|------|------|
| `entrypoint` | `aura:streamableHttp` |
| `kind` | **mcp only** (`agent` → `streamableHttp_mcp_only`) |
| `runtime` | `nodejs` 또는 `python` (브리지 → 공유 Function) |
| `function` | **NULL** |
| `config` | `transport=streamable_http` · **`mcp_endpoint` 필수** |
| `bundle_uri` / `checksum` | 서버 마커 `platform://streamable-http/{name}@{version}` + 결정적 sha256 |
| activate | Garage **미호출** · 마커 일치만 · download 거부 |

### Tenant picker / `tenant_meta`

`GET /v1/tenants` = `tenant_meta` ∪ `DISTINCT source_meta.tenant_id` ∪ UI UUID 입력.  
응답 행: `{ id, display_name }` — 메타 없으면 `display_name=null`.  
`POST`는 `display_name`만으로 생성(UUID 자동) · `id` 주면 upsert. `PATCH`는 rename. OIDC/SSO·ACL·env CSV seed 비범위.

### `control_audit`

append-only · FORCE RLS. activate / retire / overlay upsert·DELETE / source.create 시 INSERT.  
컬럼: `actor`, `action`, `resource_type`, `resource_id`, `reason`, `at`.  
`GET /v1/audit`로 조회(읽기 전용).

---

## 프론트 스택 (M6.1)

| 관심사 | 선택 |
|--------|------|
| UI | React 19 + TypeScript |
| 빌드 | Vite (정적 `dist/`) |
| 스타일 | Tailwind CSS v4 |
| 컴포넌트 | shadcn/ui (Radix) |
| 서버 상태 | TanStack Query v5 |
| 클라이언트 상태 | Zustand (tenant·Bearer·셸) |
| 폼·검증 | React Hook Form + Zod |
| 라우팅 | React Router v7 |
| 테이블 | TanStack Table |
| HTTP | `fetch` + `X-Aura-Tenant-Id` · `Authorization` |

호출: `AURA_CONTROL_ADMIN_URL` → `aura-control-admin`만. NATS 클라이언트·`aura.rpc.control.resolve` 금지.

---

## 화면 (Phase 1)

| 화면 | 역할 |
|------|------|
| Session 셸 | Bearer · health · **헤더 Tenant switcher**(`display_name`) · toast |
| Tenant | `tenant_meta` alias 등록/rename · UUID paste advanced |
| Quotas | 조회·리셋 (한도 수정 금지) |
| Sources | kind/name/version/runtime/status · activate/retire(**confirm dialog**) · **Create → Bundles** |
| Bundle 등록 | presign → PUT → sources pending → activate |
| Overlays | upsert(`visibility` · 키별 값) · delete(**confirm + reason**) · 시크릿은 키별 참조만 |
| ACL | principals/groups/members · agent visibility · MCP grants ([`admin-acl-crud.md`](admin-acl-crud.md)) |
| Evaluations | 실험 목록·진도(Phoenix count + Job 상태)를 위에. 아래에서 데이터셋·에이전트·메트릭 선택(내장 전부 · 이름 아래 설명 · 추가 이름 · custom GEval) 후 시작. Phoenix UI 링크 없음 |
| Audit | 필터·커서 목록 (read-only) |

### UX (Sprint A · production-lean)

| 규칙 | 내용 |
|------|------|
| 파괴적 액션 | Retire / Overlay Delete / Activate → **ConfirmDialog** (대상 라벨 명시). reason은 다이얼로그 안에서만(상시 필드 금지) |
| Activate | reason 불필요 · checksum/id 요약 후 확인 |
| Tenant | 헤더 switcher가 주 경로 · 페이지 Load 버튼 없음(자동 fetch) · UUID paste는 Tenant 페이지 advanced |
| 피드백 | toast · `formatApiError` (JSON dump 금지) |

### UX (Sprint B)

| 규칙 | 내용 |
|------|------|
| Bundles | runtime 분기 · **Download scaffold** · Entrypoint selector: **`aura:createAgent`**=플랫폼 cfg 시드·무업로드 · **`aura:a2a`**(agent only)=`a2a_endpoint` 시드·무업로드 · Agent Card로 endpoint 채움 · **`aura:streamableHttp`**(mcp only)=`transport`/`mcp_endpoint` 시드·무업로드 · **`main:factory`**=Upload→zip `config.defaults.json` · Custom · Config pretty JSON · **`?from=`** · overlay copy |
| Sources | status·kind 필터 · 이름 검색(부분 일치) · **이름 클릭 = 상세 Drawer** · **Timeline = `⋯` 메뉴 → Drawer** · **Create → `/bundles`** · **New version → `/bundles?from={id}`** |
| Sources 상세 Drawer | 읽기 전용 · 열 때마다 `GET /v1/sources/{id}` · 기본 정보 · Config(키·값) · 입력 항목(선언) · 외부 주소(`egress_hosts`) · 시크릿 입력 항목은 `secret_refs` 참조 이름만(같은 키의 `config` 값 숨김) · `catalog: platform` 행은 목록 기본 정보와 안내만 |
| Overlays | 목록 중심 · New/Edit **drawer** · Delete는 ConfirmDialog 유지 |
| Tool policies | MCP 선택 → `tools/list`(annotations 힌트) 옆에서 도구별 모드·등급 · 유효 모드 미리보기 · platform 행 읽기 전용 ([`hitl-approval.md`](hitl-approval.md) §3.6) |
| Audit | `GET /v1/audit?action=` 서버 필터 · source/overlay 리소스 딥링크 · 표 열 간격은 Sources와 같이 `th`/`td` 오른쪽 여백(마지막 열 제외) · `at`는 API ISO 원문 |
| Tenant alias | `tenant_meta` DDL + POST/PATCH · 헤더/목록에 `display_name` |
| Quotas | 조회·리셋만 (한도 수정=ROADMAP `[~]`) |

### 표시 규칙 (사람 우선)

API·세션 값은 그대로 UUID / `bundle_uri` / checksum. UI 첫 줄만 사람이 읽는 라벨로 둔다.

| 규칙 | 내용 |
|------|------|
| 식별자 | 화면에는 `shortId` (앞 8자…) · 전체 값은 title·복사 |
| Source | 선택·목록 라벨 = `kind / name / version · status` · 값은 `id` |
| Tenant | tenants DDL 없음 → 표시도 UUID 단축 · 직접 입력 유지 |
| Bundle | **nodejs/python**: scaffold zip→로컬 개발→**소스 zip 업로드**(멀티파일 · `node_modules` 제외) · 단일 파일 하위호환. **custom**: `function`만 |
| Overlay | source select · New=source Config **키 시드**(value 빈칸) · 저장 시 빈 value 키 삭제(상속) · `visibility`(`private`·`group`·`tenant`) 선택 · 키별 시크릿 참조는 목록에 키 이름만 표시하고 저장 시 유지 · Edit drawer · Sources→`/overlays?source=` |
| Config | 키·값 행 폼 → 객체 · 빈 행=생략 · `runtime` 키 금지(스키마) |
| 시크릿 | combobox=`GET /v1/secrets` · Create/Rotate=`PUT /v1/secrets/{name}` · PG 평문 금지 · at-rest=etcd · 값 재조회 금지 · [`secrets-k8s-ref.md`](secrets-k8s-ref.md) |

### Secrets 페이지 (MCP/API Key · 연결 테스트)

Chat UI 빌더는 Key를 받지 않는다. Admin **Secrets** 화면에서:

| 동작 | API |
|------|-----|
| 목록 | `GET /v1/secrets` (이름·키 메타만) |
| 생성/교체 | `PUT /v1/secrets/{name}` write-only |
| 연결 테스트 | UI: 저장 성공=형식·upsert OK 표시 · **원격 MCP ping RPC는 후속**(없으면 안내 문구만) |

MCP 입력 항목의 공통 시크릿은 Bundles Config 표에서 공통(shared) Secret 키로 고른다([`bundle-inputs-user-secrets.md`](bundle-inputs-user-secrets.md) §6.1). Overlay에는 단일 `secrets_ref`가 없다.

**후속(비 MVP):** 부서 ACL · 스케줄 · ops KPI 대시보드 · Session History.

---

## DDL apply vs lab wipe

| 경로 | 동작 |
|------|------|
| `apply-admin-ui.sh` / `apply-product.sh` | [`control_meta.sql`](../sql/control_meta.sql) **ensure only** (`CREATE IF NOT EXISTS`) — **행 유지** |
| `init-control-meta.sh` | [`control_meta_reset.sql`](../sql/control_meta_reset.sql) DROP CASCADE 후 ensure — **랩 초기화 전용** |

스키마 진화(ALTER)는 후속 migrate. 배포로 테넌트·번들·audit을 지우지 않는다.

## 검증

```bash
bash deploy/scripts/build-admin-images.sh
bash deploy/scripts/check-admin-ui.sh
bash deploy/scripts/check-admin-ui-mvp.sh
bash deploy/scripts/apply-admin-ui.sh
# lab wipe only when intentional:
# bash deploy/scripts/init-control-meta.sh
# bash deploy/scripts/register-scaffold-bundles.sh
node services/control/admin-http.selftest.js
node services/control/pooler-lookup.selftest.js
node services/admin-ui/ui.selftest.cjs
cd services/admin-ui && npm test && npm run build
# kubectl -n aura port-forward svc/aura-admin-ui 18080:8080
# open http://localhost:18080  Bearer=ops-dev-token
# 외부(lab opt-in Cloudflare Tunnel): deploy/docs/cloudflare-tunnel-admin-ui.md
```

PASS = 문서·DDL·API·상태머신·서버 checksum·audit GET·Pooler lookup·React Admin UI 계약 일치. live Garage/Pooler = Non-goal(injectable).

lab 연쇄 (register→`/v1/sources`→nginx `/agent` invoke · 브라우저 없음):  
`bash deploy/scripts/smoke-admin-register-invoke.sh` · 스위트 [`lab-e2e-suite.md`](lab-e2e-suite.md).
