# AGENTS.md

This file provides guidance to AI coding assistants (Claude Code, Codex, Gemini, ...) when working with code in this repository. `CLAUDE.md`와 `GEMINI.md`는 이 파일로의 심볼릭 링크다 — 정본은 `AGENTS.md` 하나.

에이전트·기여자가 **무엇을 어디서 읽고 어떻게 실행하는지**만 담는다. 불변 규칙은 [ARCHITECTURE.md](ARCHITECTURE.md), 일정은 [ROADMAP.md](ROADMAP.md).

에이전트 생성, 번들 등록, Overlay·Binding을 설계하거나 변경할 때는 [Aura Admin과 Chat의 에이전트 생성 원칙](ARCHITECTURE.md#aura-admin과-chat의-에이전트-생성-원칙)을 먼저 확인한다.

## 1. Documentation layout (문서 용도)

각 문서는 하나의 명확한 용도만 가진다. 같은 내용을 여러 문서에 중복하지 않는다. 한쪽을 고칠 때 다른 쪽이 같이 바뀌어야 한다면 잘못 나눈 것이므로 합치거나 한쪽이 다른 쪽을 참조하게 만든다.

| 파일 | 용도 | 위치 |
|------|------|------|
| `AGENTS.md` (이 파일, 정본) ← `CLAUDE.md`, `GEMINI.md` 심볼릭 | 수행 방법 + 문서 레이아웃 + 현황 | 루트 |
| `ARCHITECTURE.md` | **계약사항(불변 규칙)** + 컴포넌트 *간* 인터페이스 형태(스키마·레이아웃·이벤트) | 루트 |
| `MESSAGE-FLOW.md` | 전체 시스템 **메시지·호출 흐름** 다이어그램 (채널·E2E·MQT 파드·메모리·RPC) | 루트 |
| `README.md` | 저장소 방문자용 소개 + 로컬 quickstart | 루트 |
| `package.json` · `requirements.txt` · `.venv/` · `node_modules/` | 모노레포 **로컬 deps** (npm workspaces + 공유 venv; `admin-ui`는 제외·자체 lock) | 루트 |
| `Cargo.toml` · `crates/` · `services/*/` | 플랫폼 **Rust workspace** (서비스 루트 `src/` · agent/mcp는 `nodejs/`/`python/` · LLM clients=`clients/`) — [`crates/DESIGN.md`](crates/DESIGN.md) · [`deploy/docs/service-rust-phase0.md`](deploy/docs/service-rust-phase0.md) | 루트 |
| `.github/workflows/rust.yml` | Rust `cargo test` + `clippy -D warnings` + cargo를 쓰는 `check-*.sh` · 모든 PR | `.github/workflows/` |
| `.github/workflows/tests.yml` · `.github/actions/test-deps/` | Node selftest · Python pytest · UI vitest+빌드 · `check-*.sh` · 모든 PR (클러스터·시크릿 불필요) | `.github/` |
| `deploy/scripts/run-tests.sh` | 위 테스트를 로컬에서도 실행 (`node`·`python`·`checks`·`rust-checks` · 파일 이름으로 찾음) | `deploy/scripts/` |
| `deploy/scripts/check-syntax.sh` | 테스트가 없는 파일까지 문법 검사 — 셸·JS·Python(없는 이름 사용 포함 · `services/ops/backup` 등) · `pipefail`에서 가끔 잘못 실패하는 `\| grep -q`·`\| head` 금지 | `deploy/scripts/` |
| `deploy/scripts/smoke-gateway-recovery.sh` | Gateway 재연결·실행 정리와 서비스 로그를 로컬 nats-server에서 확인(클러스터 미사용) | `deploy/scripts/` |
| `deploy/scripts/smoke-source-access.sh` | 관리 API 권한 검사(ops·소유자·다른 사용자)를 임시 PostgreSQL에서 확인(클러스터 미사용) | `deploy/scripts/` |
| `deploy/scripts/refresh-functions.sh` · `apply-runtime-envs.sh` | Package·Environment를 바꾼 뒤 Function 갱신 + 응답 확인 (실행 중 작업은 끊김) — [`fission-poolmgr-leak-mitigation.md`](deploy/docs/fission-poolmgr-leak-mitigation.md) «Function 갱신» | `deploy/scripts/` |
| `deploy/scripts/smoke-tool-result.sh` | SSE에서 도구 결과가 오류면 실패 — Gateway 스모크들이 파드에 복사해 사용 | `deploy/scripts/` |
| `requirements.lock` | CI·로컬 Python 테스트 의존성 고정 (`uv pip compile --universal --python-version 3.13 --generate-hashes requirements.txt -o requirements.lock`) | 루트 |
| `ROADMAP.md` | 수행 계획(마일스톤·순서·미결정 항목) | 루트 |
| `<comp>/DESIGN.md` | 컴포넌트 *내부* 설계 + `## Commands` | 코드 진입 시: `services/memory/`, `services/control/`, `runtimes/` 등 |
| `deploy/SETUP.md` | 클러스터 부트스트랩 런북 (NATS·KEDA·Fission) | `deploy/` |
| `deploy/docs/` | 배포·스모크 **계획** 문서 (… · **인프라 핀** [`infra-version-pins.md`](deploy/docs/infra-version-pins.md) · **poolmgr 완화** [`fission-poolmgr-leak-mitigation.md`](deploy/docs/fission-poolmgr-leak-mitigation.md) · **tenant scaffold** [`tenant-bundle-scaffold.md`](deploy/docs/tenant-bundle-scaffold.md) · **multi-file zip** [`tenant-bundle-multifile.md`](deploy/docs/tenant-bundle-multifile.md) · **관리 UI** [`admin-ui.md`](deploy/docs/admin-ui.md) · **Chat UI** [`chat-ui.md`](deploy/docs/chat-ui.md) · **Cloudflare Tunnel(lab)** [`cloudflare-tunnel-admin-ui.md`](deploy/docs/cloudflare-tunnel-admin-ui.md) · **LLM 콘텐츠 라우터** [`llm-gateway-router.md`](deploy/docs/llm-gateway-router.md) · **GHCR 이미지** [`ghcr-images.md`](deploy/docs/ghcr-images.md) · **Gateway invoke E2E** [`gateway-agent-invoke-e2e.md`](deploy/docs/gateway-agent-invoke-e2e.md) · **lab E2E 스위트** [`lab-e2e-suite.md`](deploy/docs/lab-e2e-suite.md) · **memory inject E2E** [`memory-inject-e2e.md`](deploy/docs/memory-inject-e2e.md) · **외부 RAG MCP** [`external-rag-mcp.md`](deploy/docs/external-rag-mcp.md) · **`secrets_ref` K8s** [`secrets-k8s-ref.md`](deploy/docs/secrets-k8s-ref.md) · **번들 입력 항목·개인 시크릿** [`bundle-inputs-user-secrets.md`](deploy/docs/bundle-inputs-user-secrets.md) · …) | `deploy/docs/` |
| `.github/workflows/images.yml` | 제품 이미지 GHCR 게시 (`latest` + `sha-<short>` · **linux/amd64+arm64** · tagged **최근 3**) | `.github/workflows/` |
| `.factory/cd.yaml` | factory **tenant_cd** 호스트 적용 (`driver: host` · `deploy/scripts/apply-ghcr-pin.sh`) · GHCR `sha-<short>` 핀 | `.factory/` |
| `scaffolds/` | 테넌트 agent/MCP **로컬 번들 샘플** + [`ALLOWED_PACKAGES.md`](scaffolds/ALLOWED_PACKAGES.md) allowlist (핀=`services/*/package.json`·`requirements.txt`) | 루트 |
| `external_rags/` | 외부 RAG **통합 팩 카탈로그** (`<name>/{docs,install,register}/`) — 엔진 설치는 테넌트/업스트림 · 제품 `deploy/k8s` 비포함 · 계약 [`deploy/docs/external-rag-mcp.md`](deploy/docs/external-rag-mcp.md) | 루트 |
| `mcp_connectors/` | 외부 SaaS **MCP 번들** (zip · `main:factory` · 공유 mcp-invoke) — agent-builder `mcp-server` 이식 (`gcalendar` · `gdrive` · `gmail` · `slack` · `notion` · `tavily`) + DidimRAG 검색(`didimrag` · 원본 jar 재구현) · deps 없음(`fetch`) · 자격 증명=번들 입력 항목([`bundle-inputs-user-secrets.md`](deploy/docs/bundle-inputs-user-secrets.md)) | 루트 |
| `deploy/sql/` | 메모리·컨트롤·런타임 PG DDL (… · **`control_meta.sql` ensure**(+`ephemeral`) · **`control_meta_reset.sql` 랩 wipe** · **memory_*·`agent_checkpoints` ensure**(DROP 금지) · **`memory_partitions_ensure.sql`**(월 창 −1…+3 · 활성 임베딩 리프) · **`memory_reset.sql` 랩 wipe**) | `deploy/sql/` |
| `deploy/k8s/control-ephemeral-gc/` | ephemeral source **CronJob** (7일 retire · ns `aura`) | `deploy/k8s/control-ephemeral-gc/` |
| `deploy/docs/source-ephemeral.md` | `source_meta.ephemeral` · publish · GC | `deploy/docs/` |
| `deploy/docs/bundle-identity.md` | 번들 정체성 = 이름(버전 묶음) · agent 소유자 `name_taken` · 바인딩 키=`source_meta.id`(버전별 · 미리 채우기 없음) · 빌더 slug+`display_name` · retire 고정 검사 `409 source_in_use` | `deploy/docs/` |
| `deploy/k8s/` | **제품** 매니페스트 (NATS base · PG · memory/agent/mcp/gateway …) — 프로덕션 후보 | `deploy/k8s/` |
| `deploy/k8s/base/` | NATS JetStream Kustomize | `deploy/k8s/base/` |
| `deploy/k8s/nats-mtls/` · `nats-mtls-mixed/` | NATS mTLS overlay(mTLS만 · 전환용 평문 동시 허용) — [`nats-mtls-secrets.md`](deploy/docs/nats-mtls-secrets.md) | `deploy/k8s/` |
| `deploy/k8s/nats-client-tls/` | NATS 클라이언트 인증서 Kustomize component(`deployment`·`cronjob`·`environment`) — NATS에 붙는 새 워크로드는 `components:`에 추가하고 `nats-certs.sh`에 이름 등록 · Secret 없으면 평문 | `deploy/k8s/nats-client-tls/` |
| `deploy/scripts/nats-certs.sh` · `nats-box-lib.sh` | 자체 CA·서버·서비스별 인증서 발급과 연결 상태 확인 / 스크립트의 nats-box 파드 공용 함수 | `deploy/scripts/` |
| `deploy/k8s/runtime-envs/` | Fission 런타임×계급 공용 Environment — `aura-nodejs-async|sync` · `aura-python-async|sync` (후속 custom) | `deploy/k8s/runtime-envs/` |
| `deploy/k8s/nats-rpc-bridge/` | 공용 NATS Core RR→Fission Router 브리지 (`aura-nats-rpc-bridge` replicas≥2 · **in-flight** KEDA `metrics-api` · **ns `aura`** · deps 포함 이미지) | `deploy/k8s/nats-rpc-bridge/` |
| `deploy/k8s/nats-task-bridge/` | agent/mcp async JetStream→Router 브리지 (`aura-nats-task-bridge` · runtime→Function · **ns `aura`**) | `deploy/k8s/nats-task-bridge/` |
| `services/nats-rpc-bridge/` | RPC 브리지 DESIGN + Rust (`aura-nats-rpc-bridge` · 중계만 · handler 금지 · recall/resolve Service HTTP) | `services/nats-rpc-bridge/` |
| `services/nats-task-bridge/` | task 브리지 DESIGN + Rust (`aura-nats-task-bridge` · 중계만 · handler 금지 · agent/mcp) | `services/nats-task-bridge/` |
| `deploy/k8s/agent-invoke-py/` · `mcp-invoke-py/` · `mcp-invoke-rpc-py/` | Python 병행 Function/Package (**MQT 없음** · task/rpc 브리지) | `deploy/k8s/` |
| `deploy/dev/` | **smoke·로컬 하네스만** (프로덕션 제외) — [`deploy/dev/README.md`](deploy/dev/README.md) | `deploy/dev/` |
| `deploy/dev/k8s/async-smoke/` | async MQT echo (`aura.tasks.smoke` → resp/error, `minReplicaCount=0`) | `deploy/dev/k8s/async-smoke/` |
| `deploy/dev/k8s/sync-smoke/` | sync Warm (`newdeploy` MinScale≥2) + Core RR Deployment `aura-rpc-smoke-rr` (MQT 없음) | `deploy/dev/k8s/sync-smoke/` |
| `deploy/k8s/sandbox-egress/` · `services/sandbox-egress/` | Function 네임스페이스(`default`) 전체 Egress deny-default 정책 + 오프라인 판정기 — [`mcp-bundle-isolation.md`](deploy/docs/mcp-bundle-isolation.md)(정본) · [`egress-block-verify.md`](deploy/docs/egress-block-verify.md) · 적용 `apply-sandbox-egress.sh` · 랩 `smoke-sandbox-egress.sh` · 고위험 노드풀 [`high-risk-tenant-nodepool.md`](deploy/docs/high-risk-tenant-nodepool.md) | `deploy/k8s/` · `services/` |
| `deploy/docs/bundle-static-scan.md` · `deploy/sql/control_bundle_scans.sql` | 번들 정적 분석(등록·활성화 때 · 경고만) 규칙·한계·배포 / 버전별 마지막 결과 DDL(FORCE RLS · 키 값 없음) — 코드 `services/control/bundle-scan*.js` | `deploy/docs/` · `deploy/sql/` |
| `deploy/k8s/egress-proxy/` | `aura-egress-proxy` Deployment+Service+NetworkPolicy — Function의 외부 HTTPS를 Admin에 등록된 주소로만 (`services/control` Rust bin · `observe`/`enforce`) — [`egress-registration.md`](deploy/docs/egress-registration.md) · 랩 `smoke-egress-proxy.sh` | `deploy/k8s/egress-proxy/` |
| `deploy/k8s/pg-pooler/` | CNPG `Cluster` `aura-pg` + `Pooler` `aura-pg-pooler` (transaction) + DSN ConfigMap · HA draft `cluster-ha.draft.yaml` · PITR restore draft `cluster-pitr-restore.draft.yaml` | `deploy/k8s/pg-pooler/` |
| `deploy/k8s/memory-capture/` | `memory_capture` **Deployment** (`aura/memory-capture` Rust · topic LTM persist · ns `aura`) | `deploy/k8s/memory-capture/` |
| `deploy/k8s/memory-partitions/` | 월 파티션 창 **ensure CronJob** (`aura-memory-partitions-cron` · UTC 매일 · `postgres:16-alpine` psql · SQL ConfigMap=`apply-memory-ddl.sh`가 `memory_partitions_ensure.sql`로 생성 · DROP 없음) | `deploy/k8s/memory-partitions/` |
| `deploy/k8s/memory-ttl/` · `memory-archive/` · `memory-object-gc/` | memory batch **CronJob only** (`aura/memory-batch` · consolidate 승격 **퇴역** · UTC 일 1회 · ns `aura` · 셋 다 동작) | `deploy/k8s/` |
| `deploy/docs/memory-embedding.md` | 메모리 임베딩 생성(capture 뒤 + 매시 CronJob) · 벡터 검색 합류 · 유사도 하한 근거 | `deploy/docs/` |
| `deploy/k8s/memory-embed-job/` | 최신 벡터가 없는 메모리 행을 채우는 **CronJob** (`aura/memory-batch` · 매시 · ns `aura`) | `deploy/k8s/memory-embed-job/` |
| `deploy/docs/memory-capture-topic-ltm.md` | capture topic LTM (summarize→triple→persist) · 4유형 재정의 · consolidate 흡수 | `deploy/docs/` |
| `deploy/scripts/smoke-memory-capture-ltm-e2e.sh` | lab live: JetStream capture → topic/items/graph PG 검증 | `deploy/scripts/` |
| `deploy/scripts/smoke-memory-capture-retry.sh` | capture 실패→재시도→DLQ→한 번만 저장 (로컬 nats-server·PostgreSQL·PgBouncer · 클러스터 미사용) | `deploy/scripts/` |
| `deploy/sql/memory_topic_summaries.sql` | 세션 topic 라우팅/커서 SoR DDL+RLS | `deploy/sql/` |
| `deploy/sql/agent_db_role.sql` · `deploy/scripts/ensure-agent-checkpoint-dsn.sh` | agent-invoke 전용 DB 계정 `aura_agent`의 권한(`agent_checkpoints` 추가·읽기만) / 역할·비밀번호·`default/aura-agent-pg` ensure — DDL **뒤에** 실행 · 스모크 `smoke-agent-db-role.sh`(로컬 PostgreSQL·PgBouncer · `deploy/dev/agent-db-role/`) — [`agent-checkpoints.md`](deploy/docs/agent-checkpoints.md) | `deploy/` |
| `deploy/scripts/apply-memory-ddl.sh` | memory_*·`agent_checkpoints` DDL **ensure**(Pooler · 행 보존 · `apply-product.sh`가 호출) · 랩 wipe=`init-memory.sh --yes` | `deploy/scripts/` |
| `deploy/k8s/memory-recall/` | `svc-memory` recall **Deployment+Service** (`aura/memory-recall` Rust · replicas=1 lab · rpc-bridge→Service HTTP) | `deploy/k8s/memory-recall/` |
| `services/memory/` · `compliance/` | memory/compliance **Rust** → `aura/memory-{capture,recall,batch}` · `aura/compliance-erase` | `services/` |
| `deploy/docs/memory-control-hardcode.md` | memory/control-resolve/compliance-erase Fission→Deployment·CronJob 런북 | `deploy/docs/` |
| `deploy/docs/memory-capture-inline-pipeline.md` | capture in-process store/embed 통합 **선행** 계획 · 로컬 replicas=1 | `deploy/docs/` |
| `deploy/docs/memory-batch-cronjobs.md` | memory TTL/archive/object_gc **CronJob only**(consolidate 승격 퇴역 · `aura/memory-batch`) | `deploy/docs/` |
| `deploy/k8s/agent-invoke/` | `agent_invoke` Node Function (`aura-agent-invoke` · `aura-nodejs-async`; subject=`aura.tasks.agent.invoke` via **task-bridge**; PG=`agent_checkpoints`만) | `deploy/k8s/agent-invoke/` |
| `deploy/k8s/mcp-invoke/` | `mcp_invoke` Node async Function (`aura-mcp-invoke` · task-bridge; **PG 금지**) | `deploy/k8s/mcp-invoke/` |
| `deploy/k8s/mcp-invoke-rpc/` | `mcp_invoke` Node RPC Function (`aura-mcp-invoke-rpc`, **poolmgr sync**, NATS는 공용 브리지) | `deploy/k8s/mcp-invoke-rpc/` |
| `deploy/k8s/control-resolve/` | `aura-control-resolve` **Deployment+Service** (lab replicas=1 · rpc-bridge→Service HTTP · ns `aura`) | `deploy/k8s/control-resolve/` |
| `deploy/k8s/gateway/` | Gateway Deployment+Service (이미지 `aura/gateway` · **ns `aura`**, `replicas≥2`, **MQT 없음**, **PG 없음**; **AG-UI** SSE/WS + `aura.control` 업링크) | `deploy/k8s/gateway/` |
| `services/memory/` | `svc-memory` DESIGN + Rust capture/recall/batch (`src/` · `Dockerfile.{capture,recall,batch}`) | `services/memory/` |
| `services/control/` | `svc-control` **Rust** (`aura-control-admin` · `aura-control-resolve`) | `services/control/` |
| `services/admin-ui/` | 플랫폼 ops Admin UI (React+TS+Tailwind · Tenant picker · sources · bundles · overlays · audit) | `services/admin-ui/` |
| `services/chat-ui/` | Aura Chat SPA (갤러리·CreateAgent 빌더·Gateway **AG-UI**+A2UI · `base=/chat/` · admin-ui nginx bake) | `services/chat-ui/` |
| `deploy/docs/chat-ui.md` | Chat UI 계약 · ephemeral · 빌더 · AG-UI/A2UI · nginx · live 게이트 | `deploy/docs/` |
| `deploy/docs/chat-authn-edge.md` | AuthN 엣지 분리 · `local`/`oidc`/`bypass` · `verify_principal` · IdP 교체 범위 | `deploy/docs/` |
| `deploy/docs/chat-identity-acl.md` | 유저·그룹 · agent 가시성(`private\|group\|tenant\|global`) · platform 카탈로그 · MCP grant · Chat/Admin 경계 | `deploy/docs/` |
| `deploy/docs/chat-history-memory.md` | `memory_chat_sessions` · hydrate vs checkpoints | `deploy/docs/` |
| `deploy/docs/chat-favorites.md` | Gallery 즐겨찾기 · `control_favorites` SoR · `/v1/favorites` | `deploy/docs/` |
| `deploy/docs/chat-attachments.md` | Chat 첨부 · `refs/`presign · `input.attachments` · DragOverlay | `deploy/docs/` |
| `deploy/docs/chat-feedback.md` | 👍👎 · `control_chat_feedback` SoR · `/v1/feedback` · audit | `deploy/docs/` |
| `deploy/docs/chat-self-service.md` | Chat 셀프서비스 · `/v1/me` · visibility/retire · 헤더 유저/로그아웃 | `deploy/docs/` |
| `deploy/docs/admin-acl-crud.md` | Admin ACL CRUD · principals/groups · agent/MCP grant | `deploy/docs/` |
| `deploy/docs/chat-answer-sources.md` | 답변 출처 · 도구 결과 수집 · `CUSTOM answer.sources` · 본문 인용 연결 |
| `deploy/docs/chat-state-snapshot.md` | `STATE_SNAPSHOT` 패널 · `messageId` 버블 분리 | `deploy/docs/` |
| `deploy/docs/chat-rtl-p1.md` | Chat P1 RTL(갤러리 필터·dirty·subscribeRun 재연결) | `deploy/docs/` |
| `deploy/docs/content-object-lifecycle.md` | `refs/` 파일의 소유·참조·보존·삭제 상태 정책 · 소유자 미상 · erase와의 경계 | `deploy/docs/` |
| `deploy/sql/memory_content_objects.sql` | 삭제 상태 `memory_object_deletions` · 참조 `memory_content_refs` · `content_ref` 가드 트리거 (FORCE RLS) | `deploy/sql/` |
| `deploy/sql/memory_archive_files.sql` | 아카이브 파일 기록(상태 · 행 수 · sha256) + 파일별 사용자 `memory_archive_subjects`(erase 접수용) · FORCE RLS — [`memory-archive.md`](deploy/docs/memory-archive.md) | `deploy/sql/` |
| `deploy/scripts/apply-control-ddl.sh` | control DDL **ensure**(Pooler · 행 보존 · `apply-admin-ui.sh`·`apply-ghcr-pin.sh`가 이미지 전에 호출) | `deploy/scripts/` |
| `deploy/scripts/smoke-memory-lifecycle.sh` | lab: TTL·아카이브·object GC·참조 가드·임베딩과 벡터 검색(실제 모델)·erase(Admin API부터) 라이브 테스트 (임시 DB 생성·삭제 · 실제 Pooler) | `deploy/scripts/` |
| `deploy/scripts/smoke-memory-archive-restore.sh` | lab: 아카이브 파일을 빈 임시 DB에 복원해 원본과 비교 (임시 DB 2개 + 임시 RustFS) | `deploy/scripts/` |
| `deploy/scripts/throwaway-db-lib.sh` | 위 두 스모크가 source하는 임시 DB 생성·삭제 함수 | `deploy/scripts/` |
| `deploy/sql/control_attachments.sql` | Chat 첨부 업로드 소유자 기록 DDL (FORCE RLS · presign 시 control-admin 기록) | `deploy/sql/` |
| `deploy/sql/control_chat_feedback.sql` | Chat feedback DDL (FORCE RLS) | `deploy/sql/` |
| `deploy/sql/control_acl.sql` | ACL/membership DDL (FORCE RLS) | `deploy/sql/` |
| `deploy/sql/control_local_auth.sql` | 로컬 AuthN `local_auth_credentials` (bcrypt hash · RLS) | `deploy/sql/` |
| `deploy/sql/control_user_secrets.sql` | 번들 입력값 — 개인 시크릿 메타 `control_user_secrets` + 오버레이 하위 항목 `user_meta_items`(구 `control_input_bindings` 대체 · 제거 · 값은 K8s만 · FORCE RLS) | `deploy/sql/` |
| `deploy/sql/memory_chat_sessions.sql` | Chat History 카탈로그 DDL | `deploy/sql/` |
| `crates/aura-s3` | 배치용 최소 S3 클라이언트 (SigV4 · List/Head/Get/Put/Delete) | `crates/` |
| `crates/aura-log` | Rust 서비스 로그 설정(stdout · 기본 `info`, 라이브러리는 `warn` · `RUST_LOG`) — 새 서비스는 `main` 첫 줄에서 `aura_log::init()` · 토큰·프롬프트·도구 인자는 기록 금지 | `crates/` |
| `crates/aura-principal` | 공유 `verify_principal` → Principal | `crates/` |
| `services/auth/` | `aura-auth` 엣지 (local bcrypt · oidc claims exchange · HMAC mint · `Dockerfile`) | `services/auth/` |
| `deploy/k8s/auth/` | `aura-auth` Deployment+Service (`aura/auth` · ns `aura`) | `deploy/k8s/auth/` |
| `deploy/k8s/oauth2-proxy/` | 고객 IdP OIDC 엣지 (`aura-oauth2-proxy` · lab replicas=0) | `deploy/k8s/oauth2-proxy/` |
| `deploy/k8s/control-admin/` | `aura-control-admin` Deployment+Service (관리 HTTP · 이미지 `aura/control-admin` · Pooler · replicas≥2 · **ns `aura`** · Evaluations Job RBAC) | `deploy/k8s/control-admin/` |
| `deploy/k8s/admin-ui/` | Admin UI 이미지 `aura/admin-ui` (nginx · `/` ops · `/chat/` Chat · `/v1`→control-admin · `/agent/`→gateway · replicas≥2 · **ns `aura`**) | `deploy/k8s/admin-ui/` |
| `deploy/k8s/cloudflared/` | lab **opt-in** Cloudflare Tunnel (`aura-cloudflared` · remotely-managed token · origin=`aura-admin-ui` · **ns `aura`**) | `deploy/k8s/cloudflared/` |
| `deploy/docs/hitl-approval.md` | 도구 실행 승인(HITL) 거버넌스 — 정책 `control_tool_policies`(조임만 · 미등록=`auto` · 조회 실패=거부) · `agent_invoke` 1차/`mcp_invoke` 2차 게이트 · Gateway Ed25519 승인 증명 · `aura.events.agent.hitl.*` → `control_audit` · 단계(in-process → interrupt·resume → `REASONING_*`) | `deploy/docs/` |
| `deploy/docs/human-escalation.md` | 인간 담당자 이관 **설계**(미구현 · 서비스형 에이전트 `cfg.escalation` opt-in · recall/대화 이력/MCP 목록/호출 인자·리턴값 패킷 → 외부 MCP · 런 종료·세션 잠금 · 인간 UI 비범위) | `deploy/docs/` |
| `deploy/docs/async-suspend-resume.md` | 장기 비동기 작업 **중단·재개 설계 초안**(미구현 · MCP 웹훅/폴링 SEP-2663 · A2A Push/Poll · HITL 2단계를 단일 `control_async_waits`+`agent_checkpoints` interrupt·resume으로 일반화) | `deploy/docs/` |
| `deploy/docs/agent-a2a.md` | 제3자 **A2A v1.0** 에이전트 어댑터 (`aura:a2a` · `agent_invoke` 경계 · 이벤트→AG-UI · sub_agents) | `deploy/docs/` |
| `services/agent-invoke/` | `agent_invoke` DESIGN + `nodejs/` · `python/` · testdata · checkpoints · archive | `services/agent-invoke/` |
| `services/hitl/` | 도구 승인 공용 코드 (JCS 해시 · 정책 조회 · Ed25519 증명 검증 · 이벤트) — `approval.js`·`hitl_approval.py`, agent/mcp archive에 복사 | `services/hitl/` |
| `deploy/sql/control_tool_policies.sql` | 도구 실행 정책 DDL + `control_audit.detail` (FORCE RLS) | `deploy/sql/` |
| `deploy/docs/backup-restore.md` | 백업·복구 안내서 — 키 보관 · Secret 목록 · 새 클러스터 이전 · 복구 뒤 개인정보 · 자동 백업 켜기 | `deploy/docs/` |
| `services/ops/backup/` | 백업·복구 도구 `aura_backup.py`(PG+RustFS+Secret → `age` 파일) + 이미지 `aura-backup` | `services/ops/` |
| `deploy/k8s/backup/` | 자동 백업 **CronJob**(`suspend: true` · 적용 스크립트에 없음) · RBAC · 설정 예시 · CNPG 백업 역할 patch | `deploy/k8s/backup/` |
| `deploy/scripts/restore-gate.sh` · `restore-reerase.sh` | 복구 뒤 재파기가 끝나기 전 제품 적용 차단 / 재파기 Job 실행 — [`backup-restore.md`](deploy/docs/backup-restore.md) «개인정보» | `deploy/scripts/` |
| `deploy/scripts/smoke-backup-restore.sh` | 임시 PostgreSQL·RustFS·kube-apiserver 두 벌로 백업→복구 비교(클러스터 미사용) | `deploy/scripts/` |
| `.github/workflows/backup-image.yml` | PR에서 `aura-backup` 이미지 빌드 확인(게시는 `images.yml`) | `.github/workflows/` |
| `deploy/scripts/ensure-hmac-secret.sh` | 로그인 토큰 서명 키 Secret `aura/aura-hmac`(없을 때만 생성) + 세 Deployment(auth·control-admin·gateway)를 Secret 참조로 전환 — 이들 적용 **전에** 실행 | `deploy/scripts/` |
| `deploy/scripts/ensure-hitl-signing.sh` | 승인 서명 키 Secret `aura/aura-hitl-signing` + ConfigMap `default/aura-hitl`(플래그·공개키) — Function 적용 **전에** 실행 | `deploy/scripts/` |
| `deploy/dev/hitl-approval/` | 도구 승인 로컬 전 구간 하네스 (`smoke-hitl-approval-e2e.sh`) | `deploy/dev/` |
| `services/llm-gateway/` | LLM Gateway 내부 DESIGN + client egress 가드 + Fallback/과금 집계 + **`aura-auto` 휴리스틱 라우터** + **exact-match `ResponseCache`**([`llm-gateway-cache.md`](deploy/docs/llm-gateway-cache.md)) + **하드 $ budget**([`llm-gateway-budget.md`](deploy/docs/llm-gateway-budget.md)) (`aura-llm-gateway`만). Nopsy `nopsy-guardrail`·`nopsy-cache` 소비·`aura only`·`aura + nopsy` 홉. 라우팅 trait은 이 서비스가 구현([ARCHITECTURE.md](ARCHITECTURE.md) §9.4) | `services/llm-gateway/` |
| `services/otel/` | OTel attribute 허용 목록 + Function·NATS·PG span 빌더 + 자체 `maskSecrets`(`mask.js`) · 원문 opt-in redact · **의존성 없는 tracer·NATS 스팬 exporter**(`trace.js` · Python `aura_otel_trace.py` · Rust=`crates/aura-otel::trace` · `traceparent` 파싱) · Python 대응(`python/`) · 3언어 공용 fixture(`testdata/attr-policy.json` · `otlp-spans.{json,bin}`) — agent/mcp archive에 복사 | `services/otel/` |
| `services/otlp-ingester/` · `deploy/k8s/otlp-ingester/` | Rust OTLP 인젝터 `aura-otlp-ingester` (NATS Core `aura.otel.traces` queue-group → 상한 채널·더블 버퍼 → 런타임 sqlx 벌크 INSERT로 PG 스키마 `phoenix` · 5일 삭제 · `alembic_version` 검사) + Deployment(ns `aura`) | `services/` · `deploy/k8s/` |
| `services/eval-job/` · `deploy/k8s/eval-job/` | DeepEval Job 러너·이미지 `aura/eval-job` · SA `aura-eval-job` (ns `aura` · Job은 control-admin이 생성) | `services/` · `deploy/k8s/` |
| `deploy/k8s/phoenix/` · `deploy/scripts/ensure-phoenix-secret.sh` | Phoenix(23.2.0 · ops 전용 UI · 스팬 비수신 · `replicas: 1` · 내장 보존 삭제 OFF) + migrate Job / 인증·DB Secret `aura/aura-phoenix` ensure | `deploy/` |
| `deploy/dev/otlp-ingester/` | 인젝터 로컬 E2E (`run-live-tests.sh` · 임시 PostgreSQL+PgBouncer+nats-server · Phoenix 적재 비교) | `deploy/dev/` |
| `deploy/docs/agent-observability-phoenix.md` | 에이전트 관측·평가 — NATS Core(`aura.otel.traces`) → Rust OTLP 인젝터(`aura-otlp-ingester` → PG 스키마 `phoenix` · 트레이스 5일) + Phoenix(스팬 비수신 · 실험 API · 기본 1대 · 내장 보존 삭제 OFF · ops 전용) + DeepEval(ns `aura` Job · Phoenix 실험 확장) · 단계 계획 | `deploy/docs/` |
| `services/compliance/` | `compliance.erase` 작업자 (Rust · 승인된 요청의 개인정보 파기 + 잔여 집계 · `.done`/`.partial`/`.error`) | `services/compliance/` |
| `services/control/erasures.js` · `deploy/docs/compliance-erase.md` | 파기 계획·승인·취소 API `/v1/erasures`(ops · 승인 뒤 24시간 유예) · 동작/결과 해석 정본 | `services/control/` · `deploy/docs/` |
| `deploy/docs/offboarding.md` | 사용자 탈퇴·테넌트 해지 **설계**(미구현 · 마지막에 erase 호출) | `deploy/docs/` |
| `deploy/sql/compliance_erase.sql` · `job_runs.sql` | 파기 요청(유예·상호 배제)·집계 함수·지운 대화에 옛 데이터 재기록 차단 / 작업 이력+이벤트 재발행(TTL·GC·erase 공용) — control DDL **뒤에** 적용 | `deploy/sql/` |
| `deploy/k8s/compliance-erase/` | `aura.tasks.compliance.erase` **별도 Deployment** (memory 파드 비포함 · durable `aura_compliance_erase` · ns `aura`) | `deploy/k8s/compliance-erase/` |
| `services/mcp-invoke/` | `mcp_invoke` DESIGN + `nodejs/` · `python/` (async+RPC 공유 tool path · PG 금지) | `services/mcp-invoke/` |
| `services/nats-tls/` | Node·Python NATS 클라이언트 연결: TLS 옵션(`NATS_TLS_*_FILE`) · 끊겼을 때의 재연결과 대기 한도 · Rust=`crates/aura-nats` · 스모크 `deploy/scripts/smoke-nats-mtls.sh`(로컬 nats-server) | `services/nats-tls/` |
| `services/secrets-resolver/` | `secrets_ref` → map (`k8s:secret/<name>` · Fission mount) · mcp-invoke factory 직전 | `services/secrets-resolver/` |
| `deploy/k8s/mcp-secrets/` | 랩 `aura-naver-search` Secret placeholder + SA/RBAC (`resourceNames`) | `deploy/k8s/mcp-secrets/` |
| `deploy/k8s/mcp-input-secrets/` | 번들 입력 시크릿 ns **`aura-mcp-secrets`**(공통+개인) + RBAC (mcp-invoke=전용 리더 SA `aura-mcp-input-reader` 토큰 마운트·get만 · control-admin CRUD · compliance-erase delete만) | `deploy/k8s/mcp-input-secrets/` |
| `services/object-store/` | 번들 `GetObject` + Pod LRU (`get-object` · `bundle-cache`) · activate는 캐시 없음 | `services/object-store/` |
| `deploy/k8s/rustfs/` | **RustFS 단독** · 버킷 `aura-content` · Secret `aura-object-store-creds` (Barman `aura-pg` 제외 · CI 라이브 비의존) | `deploy/k8s/rustfs/` |
| `deploy/docs/object-store-rustfs-migration.md` | Garage 제거 · RustFS 단독 이관 요건 (서비스 Rust 전환과 별개) | `deploy/docs/` |
| `deploy/docs/service-rust-phase0.md` | 플랫폼 서비스 Rust **Phase 0** 기반 게이트 (workspace·CI·distroless·envelope/mTLS 패리티) | `deploy/docs/` |
| `deploy/docs/service-rust-strangler-lab.md` | Rust Strangler **lab canary** 체크리스트 (shadow→canary→cutover→deprecate·롤백) | `deploy/docs/` |
| `services/gateway/` | Gateway 내부 DESIGN + `run_id`/AG-UI B+ pass-through/`aura.control`/principal (`aura-gateway` Rust) | `services/gateway/` |
| `deploy/scripts/` | `install-runtime.sh` · `ensure-streams.sh` · `ensure-task-bridge-consumers.sh` · `apply-product.sh` · **`apply-memory-ddl.sh`(memory DDL ensure)** · **`init-control-meta.sh` · `init-memory.sh`(랩 wipe)** · `check-*.sh` · `smoke-*.sh` (… · **svc-control resolve** · **admin-ui** · **`register-scaffold-bundles`** · **`smoke-gateway-agent-invoke`** · **`smoke-lab-e2e`** · **`smoke-memory-inject-e2e`** · **`smoke-gateway-after-seq`** · **`smoke-admin-register-invoke`** · **`check-bundle-inputs`** · **`smoke-bundle-inputs-e2e`** · **`check-hitl-approval`** · **`smoke-hitl-approval-e2e`** · **`smoke-gateway-quota-kv`**(로컬 nats-server) · **`check-llm-gateway-nopsy-hop`**(형제 `../nopsy` 실제 홉 · CI SKIP) · **`mint-user-token`**(스모크용 토큰) 포함) | `deploy/scripts/` |

규칙:

- **ARCHITECTURE.md §1 (계약) vs §2 이후 (형태).** §1은 "지켜야 하는 규칙(왜)" — 짧고 단정적. §2 이후는 "그 규칙을 구현하는 모양(어떻게)" — 스키마·필드·이벤트 목록. 규칙이 바뀌면 §1을 먼저 고치고 §2 이후를 따라 고친다.
- **ARCHITECTURE.md vs `<comp>/DESIGN.md`.** ARCHITECTURE는 컴포넌트 *간*, 서브폴더 DESIGN은 해당 컴포넌트 *내부*. 두 쪽에 같은 내용을 적지 않는다.
- **ARCHITECTURE.md vs MESSAGE-FLOW.md.** ARCHITECTURE는 계약·스키마·subject 표. MESSAGE-FLOW는 **흐름 다이어그램만** — subject/수치를 복사하지 않고 ARCHITECTURE를 참조한다.
- **README.md vs ARCHITECTURE.md / DESIGN.md.** README는 **인간 독자**용이다. 계약·내부 설계는 README에 복사하지 않고 링크로만 둔다.
- **배포 가능한 패키지·실행 하네스**에는 README를 둘 수 있다 — 해당 디렉터리 **로컬 사용법만**.
- **`deploy/k8s/` = 제품**, **`deploy/dev/` = smoke·로컬 하네스**. 스모크 매니페스트를 `deploy/k8s/`에 두지 않는다. 프로덕션 apply 경로에 `deploy/dev/`·`apply-split-deploy.sh`·`smoke-*.sh`를 넣지 않는다.
- **Fission Environment는 `deploy/k8s/runtime-envs/` 런타임×계급 공용** (`aura-nodejs-*` · `aura-python-*`; 후속 custom). 서비스별 Environment·서비스별 `*-rr` Deployment를 추가하지 않는다. **제품 Fission Function = agent 2 + MCP 4만.** memory capture/recall · control-resolve · compliance-erase는 ns `aura` Deployment; memory batch는 CronJob([`memory-control-hardcode.md`](deploy/docs/memory-control-hardcode.md) · [`memory-batch-cronjobs.md`](deploy/docs/memory-batch-cronjobs.md)). sync RPC: `aura-nats-rpc-bridge` → recall/resolve는 **Service HTTP**, mcp는 Fission Router(`poolmgr`). agent/mcp async는 `aura-nats-task-bridge` → Router(언어별 MQT 금지).
- 파일이 새로 생기거나 용도가 바뀌면 위 표를 즉시 갱신한다.
- 배포 런북은 `deploy/SETUP.md`, Kustomize는 `deploy/k8s/base/`, CI는 [`.github/workflows/rust.yml`](.github/workflows/rust.yml)(cargo test/clippy)·[`.github/workflows/tests.yml`](.github/workflows/tests.yml)(Node·Python·UI·정적 검사)·[`.github/workflows/images.yml`](.github/workflows/images.yml)(GHCR 이미지 16종). **빈 stub을 만들지 않는다** — 실제 절차·매니페스트가 생길 때 작성한다.

## 2. 수행 방법 (How we work in this repo)

- 계획·설계·구현 변경은 해당 문서를 먼저(또는 함께) 고친다: 계획 → `ROADMAP.md`, 설계·규칙 → `ARCHITECTURE.md` 또는 `<comp>/DESIGN.md`, 워크플로 → 이 파일.
- 코드가 처음 들어오는 컴포넌트는 그 폴더의 `DESIGN.md`를 함께 만들고, 필요 시 이 파일 §1 표·`ARCHITECTURE.md` §1을 갱신한다.
- 컴포넌트에 첫 코드가 들어오면 `DESIGN.md`에 **`## Commands`** 를 추가한다. 그 전까지 존재하지 않는 명령을 만들지 않는다.
- 개발은 TDD다. (스켈레톤 → 테스트 → 구현)
- 한국어/영어 혼용 허용. 한 문서 내 일관성(한국어 본문 + 영어 식별자).

### 참고 저장소 (계승 금지)

아이디어만 참고한다. 스키마·코드를 복사·이식하지 않는다.

- 로컬 `aura_old` (구 헬프데스크 Aura)
- [yoosungung/agent-runtime](https://github.com/yoosungung/agent-runtime)

## 3. Status

**기획 문서 고정 완료** — [ARCHITECTURE.md](ARCHITECTURE.md)·[ROADMAP.md](ROADMAP.md)·[README.md](README.md).

M0: NATS·KEDA·Fission 설치 + 스트림 + async/sync 분리(V0.1) + async echo/poison + V0.2 sync Core RR + **V0.4 `AURA_DLQ` ① Term** + **PG+Pooler 스모크 계획** 완료.  
M1 진행: BM25=`tsvector` 확정 · **Pooler=CNPG `Pooler` transaction** + [`deploy/k8s/pg-pooler`](deploy/k8s/pg-pooler/) · `check-pg-pooler.sh` · **V1.1 RLS 실측** · **Multi-AZ/PITR 초안** · **`memory_items` LIST+월 RANGE+RLS** · **`memory_audit` 월 RANGE+RLS** + svc-memory 쓰기 기록 · **`memory_nodes`/`memory_edges`+RLS** · **edges out/in partial + 순회 한도** · **`memory_embeddings` LIST+세대 교체** [`deploy/docs/memory-embeddings-generation.md`](deploy/docs/memory-embeddings-generation.md) · **활성 임베딩 핀** [`deploy/docs/memory-embedding-active.md`](deploy/docs/memory-embedding-active.md) (`BAAI/bge-m3`/`1`/`1024`) · **TTL 수치** [`deploy/docs/memory-ttl-policy.md`](deploy/docs/memory-ttl-policy.md) (14d/24mo/12mo) · **short_term embed 가드 + iterative_scan/`ef_search=40`** [`deploy/docs/memory-embed-guard-iterative-scan.md`](deploy/docs/memory-embed-guard-iterative-scan.md) · **HNSW 왜곡 픽스처** [`deploy/docs/memory-hnsw-multitenant-fixture.md`](deploy/docs/memory-hnsw-multitenant-fixture.md) · **`memory_items` 실 INSERT/UPSERT** (`store.rs` · live `SqlxClient` + lab RecordingClient) · [`services/memory/DESIGN.md`](services/memory/DESIGN.md) · `check-memory-store.sh` · `check-memory-live-pooler-s3.sh`.  
M2 진행: **`memory_capture`** inline pipeline · **임베딩 생성** [`memory-embedding.md`](deploy/docs/memory-embedding.md) · **recall short_term+BM25+vector** `check-memory-recall.sh`(graph 분기 미구현) · **Agent 주입 계약** [`deploy/docs/agent-inject-contract.md`](deploy/docs/agent-inject-contract.md) · `check-agent-inject-contract.sh` · **Object Store=RustFS 단독** [`deploy/docs/object-store-content-ref.md`](deploy/docs/object-store-content-ref.md) · [`object-store-rustfs-migration.md`](deploy/docs/object-store-rustfs-migration.md) · **고아 GC V2.2**(설계만 · 구현 잔여).  
M3 진행: **`svc-control` resolve** · **`pooler_select` SQL** · **`agent_invoke`/`mcp_invoke`** · **Gateway Fair Queue + inflight release(SSE cancel 포함)** · **Gateway lab E2E live SSE** [`deploy/docs/gateway-agent-invoke-e2e.md`](deploy/docs/gateway-agent-invoke-e2e.md) · `smoke-gateway-agent-invoke.sh` · LLM Gateway(Circuit Breaker 포함) · NATS mTLS(랩 적용 · 인증서가 있는 클라이언트만 접속) · Function 권한 축소·`default` Egress 차단(랩 적용) (CNI FQDN=후속).  
M3.5 진행: Node/Python **`createAgent` → LLM Gateway(ollama lab) + MCP tool 스트림** · Package **archive** · MCP **`tools/list`** · **`agent_checkpoints` writer/resume**(Node·Python · 전용 DB 계정 · 랩 적용) · **공유 Function + cfg별 에이전트** · **번들 GetObject + Pod LRU** · RustFS `aura-content` · Garage 제거 완료.  
M3.6 진행: **python-env 병행** · **fastapi-env 전환** (`python-fastapi-env:1.35.0` · async `concurrency:2` Untap 완화) · `source_meta.runtime` · task/rpc 브리지 · `services/*/nodejs|python` ([`deploy/docs/multi-env-followup.md`](deploy/docs/multi-env-followup.md)).
인프라 핀: NATS `2.15.3` · RustFS `1.0.7` · KEDA `2.20.2`·Fission `1.27.0`·CNPG/PG16 유지 · poolmgr 완화([`infra-version-pins.md`](deploy/docs/infra-version-pins.md) · [`fission-poolmgr-leak-mitigation.md`](deploy/docs/fission-poolmgr-leak-mitigation.md)).  
M4 진행: consolidate **실 PG 승격** · **graph write** · **TTL 파티션 DROP** · **고아 객체 GC** · **콜드 episodic Parquet 아카이브**(`aura/memory-batch`) · **OTel** allowlist·스팬 빌더(미배선) · **compliance.erase**(개인정보 파기 · 탈퇴/해지=후속) · **PITR 드릴 #1(lab)** · **live sqlx/Pooler+S3 배선** (Collector live·erase 운영화·CNPG/Barman 재드릴=M5).  
M5 진행: **LLM Gateway Fallback + 과금** · **M5.1 `aura-auto` 라우터** · **exact-match cache** · **하드 $ budget** · **고위험 RuntimeClass/노드풀** 정책 · **DLQ Replay** · **정기 PITR 캘린더** (NATS Account=잔여).  
M6 진행: **관리 UI ops-only MVP** · 관리 HTTP · checksum activate · `control_audit` · resolve Pooler SELECT.  
M6.1 진행: **Admin UI React** · Audit · PG SoR · Phase2 quota 조회·리셋.  
M6.2: **live `aura.rpc.gateway.quota`** (control-admin→rpc-bridge→Gateway `/rpc`) · 쿼터 카운터=JetStream KV `aura_quota`(랩 적용).  
**Chat UI:** [`deploy/docs/chat-ui.md`](deploy/docs/chat-ui.md) · `check-chat-ui.sh` · `services/chat-ui` · 갤러리+빌더+`ephemeral` · admin-ui nginx `/chat/`+`/agent/` bake · **live SSE 게이트 PASS** · **AG-UI B+(seq/`after_seq`)+A2UI** · favorites/첨부/피드백/셀프서비스 · **Platform catalog ACL**(`tenant`/`global` · `AURA_PLATFORM_TENANT_ID`) · **local Login·비밀번호 변경** · Admin ACL Set password · secrets Key UI=admin.  
**GHCR 이미지:** [`deploy/docs/ghcr-images.md`](deploy/docs/ghcr-images.md) · `check-ghcr-images.sh` · `images.yml` (gateway/llm/bridges/admin/control-resolve/memory-{capture,recall,batch}/compliance-erase · `latest`+`sha-<short>` · **linux/amd64+arm64** · keep 3 · 랩 `:local` 비상).  
**도구 승인(HITL) 1단계:** [`hitl-approval.md`](deploy/docs/hitl-approval.md) · 구현됨 · 기본 `off` · 랩은 `on`(2026-12-24) · `check-hitl-approval.sh`.  
**Lab E2E:** [`lab-e2e-suite.md`](deploy/docs/lab-e2e-suite.md) · `smoke-lab-e2e.sh` (register→inject→AG-UI invoke→`after_seq`).  
**Agent 관측:** [`agent-observability-phoenix.md`](deploy/docs/agent-observability-phoenix.md) · Phoenix+DeepEval(Opik 대체) · 속성 정책 3언어 패리티 · NATS 스팬 exporter(3언어) · `traceparent` 전파 · Gateway/LLM Gateway/agent/mcp 스팬 · OTLP 인젝터 · Phoenix 매니페스트 · 원문 opt-in(`tenant_meta.capture_content`) 랩 적용(원문 저장은 기본 off). 
다음: **미배선 해소**([ROADMAP 「실구현·배선 잔여」](ROADMAP.md#실구현배선-잔여-2026-12-22-코드-대조) · M4 `[ ]`) · async 콜드 p95 · M5 잔여(NATS Account) · Gateway 실행 상태 공유(2대 전제) · k8s GHCR 컷오버 · agent/MCP Function live canary · **Nopsy 공유 crate 소비(`rev` `64b9939`)**([`ROADMAP.md`](ROADMAP.md)).

요약 계약(목표 · 구현 여부는 위 현황): NATS 삼원화+DLQ+control 업링크; Fair Queue; **AG-UI 풀스택 SoR(`aura.stream`+seq)**; LLM Gateway; 샌드박스/mTLS; PG Pooler+HA; GDPR erase; Warm sync SLA; `svc-memory`; 수명 파티션; iterative_scan; edges 가드. NATS Account는 출시 후.
