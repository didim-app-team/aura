# svc-memory (내부 설계)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #3–#5 · §2.1 · §3.2–§3.3 · §4.2 · §5 · §6.3.  
일정: [ROADMAP.md](../../ROADMAP.md) M1–M2 (store/embed 모듈 · recall hybrid RRF) · M4 (consolidate/ttl/archive/object_gc **CronJob** · graph walk · **graph write**).  
DDL: [`deploy/sql/`](../../deploy/sql/) · 활성 핀: [`deploy/docs/memory-embedding-active.md`](../../deploy/docs/memory-embedding-active.md) · 가드: [`deploy/docs/memory-embed-guard-iterative-scan.md`](../../deploy/docs/memory-embed-guard-iterative-scan.md) · 승격: [`deploy/docs/memory-consolidate-promotion.md`](../../deploy/docs/memory-consolidate-promotion.md) · 그래프 읽기: [`deploy/docs/memory-graph-traversal.md`](../../deploy/docs/memory-graph-traversal.md) · 그래프 쓰기: [`deploy/docs/memory-graph-write.md`](../../deploy/docs/memory-graph-write.md) · TTL: [`deploy/docs/memory-ttl-drop.md`](../../deploy/docs/memory-ttl-drop.md).

**이 문서 범위:** `svc-memory` **store**/ **embed** **모듈**(capture in-process) + **recall**(sync Deployment) + **consolidate**/ **ttl**/ **archive**/ **object_gc**(**CronJob one-shot** · `aura/memory-batch` · 상시 Deployment 없음).  
하드코드 런북: [`deploy/docs/memory-control-hardcode.md`](../../deploy/docs/memory-control-hardcode.md) (`erase≠object_gc`).  
캡처 통합: [`memory-capture-inline-pipeline.md`](../../deploy/docs/memory-capture-inline-pipeline.md).  
Chat History: [`src/chat_history.rs`](src/chat_history.rs) · HTTP [`src/chat_http.rs`](src/chat_http.rs) (recall bin) · capture upsert(세션 행 + 원문 `memory_chat_messages`) in [`persist.rs`](src/persist.rs) · DDL [`deploy/sql/memory_chat_sessions.sql`](../../deploy/sql/memory_chat_sessions.sql) · [`memory_chat_messages.sql`](../../deploy/sql/memory_chat_messages.sql) · [`chat-history-memory.md`](../../deploy/docs/chat-history-memory.md). Resummarize=`POST /v1/chat/sessions/:id/resummarize`(recall bin).  
Summarizer: [`src/summarizer.rs`](src/summarizer.rs) — 턴 전사(질문+답변+조각 메모) → LLM Gateway route/summary + triple(`AURA_LLM_GATEWAY_URL` · `AURA_MEMORY_SUMMARY_MODEL`) · 실패·미설정 시 결정적 폴백 ([`memory-capture-topic-ltm.md`](../../deploy/docs/memory-capture-topic-ltm.md)).  
**Non-goals (본 슬라이스):** LLM extract 본문 · 파드→Ollama/TEI **직접** · live 클러스터 smoke를 CI PASS 필수 조건으로 두지 않음 · Object Store 어플라이언스 · `WITH RECURSIVE` · AG-UI verbatim transcript.

수치·모델 발명 금지 — 생산 임베딩은 이미 `BAAI/bge-m3:1` 핀. store는 `memory_items` INSERT/UPSERT; embed는 Gateway 벡터를 `memory_embeddings` halfvec로 UPSERT. 단독 store/embed Deployment **퇴역**.

---

## 경계

| 항목 | 값 |
|------|-----|
| 유일 쓰기 | `svc-memory` **store 모듈**만 `memory_*` 쓰기 경계 (§1 #5) — capture가 in-process 호출 |
| 실행 계급 (쓰기·배치) | capture=`aura/memory-capture` Deployment · 배치=`aura/memory-batch` **CronJob only**(상시 파드 없음) |
| 실행 계급 (recall) | **sync** Deployment replicas=1 · NATS는 **공용 `aura-nats-rpc-bridge`** → Service HTTP · **MQT 없음** |
| PG | **CloudNativePG Pooler**만 — host `aura-pg-pooler…` (`AURA_DATABASE_HOST`). primary/Pod IP 금지. recall 읽기는 **RO Pooler** 가능(§9.6) |
| 테넌트 GUC | 매 트랜잭션 시작: `SELECT set_config('app.tenant_id', $1, true)` (SELECT 경로 포함) |
| 금지 | `set_config(..., false)` · 세션 `SET app.tenant_id` · 트랜잭션 밖 테넌트 상태 의존 · **`short_term` embed INSERT** · **recall에 MessageQueueTrigger / JetStream lag ScaledObject** |

---

## `memory_audit` 기록

DDL·월 RANGE·RLS·12개월 DROP은 이미 있다. 이 절은 **기록 액션**(L0에 목록 없음 · 티켓 `985612de`). 코드: [`src/audit.rs`](src/audit.rs).

| action | 쓰기 |
|--------|------|
| `store` | `memory_items` UPSERT · episodic replace · fact close / supersede / metadata |
| `embed` | `memory_embeddings` UPSERT (실제 저장된 행만) |
| `graph` | node UPSERT · edge INSERT · edge expire |
| `topic` | `memory_topic_summaries` UPSERT |
| `chat` | session upsert · message insert · rename/hide/resummarize |

| 항목 | 규칙 |
|------|------|
| 시점 | 그 쓰기와 **같은** `with_tenant_tx`. 쓰기 실패면 감사도 ROLLBACK |
| GUC | `set_config('app.tenant_id', $1, true)` 만. `tenant_id`는 `current_setting('app.tenant_id', true)::uuid` |
| `detail` | 해시·길이·id·`content_ref`만. **원문·요약 본문·시크릿·임베딩 벡터·엔티티 이름 금지** |
| store | `item_id` · `memory_type` · `op` · `content_sha256` · `content_len` · `content_ref`(있으면, GC live hit) |
| embed | `item_id` · `model_key` · `dims` · `memory_type` |
| graph | `op` · `entity_type` · `name_sha256` · `relation_type` · node/edge id |
| topic/chat | `topic_id`/`session_id` · `summary_sha256` · `message_count` · `messages_sha256` |
| 멱등 | 재배달 UPSERT는 append-only라 감사 행이 더 남을 수 있음 |

**Non-goals (이 슬라이스):** capture/agent 직접 INSERT · recall 읽기 · TTL 파티션 DROP · archive 행 삭제 · object_gc · 퇴역 promote.

---

## Store 모듈 (Deployment 퇴역)

코드: `services/memory/src/store.rs` · `handle_store_request` · capture in-process. 성공 쓰기는 같은 TX에서 `memory_audit` (`action=store`).  
단독 topic `aura.tasks.memory.store` / `deploy/k8s/memory-store` Deployment **제거**.

| 항목 | 규칙 |
|------|------|
| GUC | `with_tenant_tx` → `set_config('app.tenant_id', $1, true)` 만 |
| 쓰기 | `INSERT INTO memory_items … ON CONFLICT (id, memory_type, created_at) DO UPDATE` |
| 본문 | `content` 인라인 **또는** `content_ref`→`metadata.content_ref` (빈 content 허용) |
| tsv | `content_tsv` GENERATED — INSERT 컬럼 목록에 **넣지 않음** |
| 멱등 | 동일 `(id, memory_type, created_at)` 재배달 → UPSERT |
| 클라이언트 | lab=`RecordingClient` · live=`SqlxClient`(`pg_dsn` · `open_pg_client`) |
| 금지 | stub `SELECT` 쓰기 경로 · capture 파일 내 SQL |

---

## Embed 모듈

계약·판정 규칙·수치 = [`deploy/docs/memory-embedding.md`](../../deploy/docs/memory-embedding.md). 코드 `src/embed.rs`.

| 항목 | 내용 |
|------|------|
| 호출 | capture: `embed_captured`(커밋 뒤 · 실패해도 capture 성공) · 배치: `run_embed`(`aura-memory-embed` · `handle_embed_request` · CronJob [`memory-embed-job`](../../deploy/k8s/memory-embed-job/)) |
| 공용 경로 | 둘 다 `embed_pending`: 최신 벡터가 없는 행 64건씩 → Gateway `/v1/embeddings` → 행 잠금·본문 해시 재확인 후 UPSERT |
| 쓰기 | `INSERT INTO memory_embeddings … ON CONFLICT (item_id, model_key) DO UPDATE` · `with_tenant_tx` |
| 핀 | `AURA_EMBEDDING_MODEL`/`VERSION`/`DIMS` → `model_key=model:version` (기본 `BAAI/bge-m3:1` · 1024) · 차원이 다른 응답은 저장하지 않는다 |
| `short_term` | 대상 SQL과 `should_skip_embed`에서 제외 + DDL CHECK |
| Deployment | 단독 `aura-memory-embed` Deployment·`aura.tasks.memory.embed` 큐는 **퇴역** |

## Capture Deployment (§3.2 · inline pipeline)

계획: [`deploy/docs/memory-capture-inline-pipeline.md`](../../deploy/docs/memory-capture-inline-pipeline.md).  
코드: `src/capture.rs` · bin `src/bin/aura-memory-capture.rs`.  
이미지: **`aura/memory-capture`** (`Dockerfile.capture`) — batch 바이너리 **미포함**.

| 필드 | 값 |
|------|-----|
| topic | `aura.tasks.memory.capture` |
| consumer | `aura_memory_capture` |
| stream | `AURA_TASKS` |
| respTopic | `aura.events.memory.capture.done` |
| errorTopic | `aura.events.memory.capture.error` |
| image | `aura/memory-capture` |
| replicas | **1** (lab) |
| 매니페스트 | [`deploy/k8s/memory-capture/`](../../deploy/k8s/memory-capture/) |

한 프로세스에서 **topic LTM**: load topics → summarize → triple → **`persist_capture_result`**(topic+items+graph 단일 TX) → embed (`short_term` 스킵).  
정본: [`memory-capture-topic-ltm.md`](../../deploy/docs/memory-capture-topic-ltm.md).  
같은 사실은 한 행으로, 바뀐 사실은 확실할 때만 닫는다(`src/facts.rs`): 같은 문서 «사실 합치기 · 교체».  
실패·재시도·DLQ·중복 방지: 같은 문서 «실패 · 재시도 · 중복 방지». consumer는 있으면 그대로 쓴다(없을 때만 `AckWait=60s` · `MaxDeliver=5`로 생성).  
입력: §8 envelope (`tenant_id` · `payload.session_id` · `text`|`recent_turns`|`messages` · 선택 `turn_id`/`existing_summaries`/`triples`).  
성공: `type: memory.capture.done` · `payload.{topic,items,triples,graph,embedded,embedding}`(`embedded`=유형별 대상 여부 · `embedding`=실제 결과).  
금지: capture 파일에 SQL 인라인 · 캡처 이미지에 ttl/archive/object_gc · Fission MQT · 유형 승격 CronJob.

---

## 작업 이력 (`src/job_runs.rs`)

TTL·object GC는 `batch_event::run_job`으로 실행한다: 이력 시작 → 작업 → 결과+이벤트 기록 → 밀린 이벤트 발행. 동작은 [`memory-batch-cronjobs.md`](../../deploy/docs/memory-batch-cronjobs.md#작업-이력이벤트-재발행). `compliance.erase`도 같은 표를 쓴다.

capture는 `memory_items.metadata.turn_id`와 `memory_edges.props.turn_id`를 남긴다 — erase가 "언제 요청한 대화인가"를 판정하는 근거다. 파기 유예 중에는 승인 전후의 턴을 한 topic으로 합치지 않는다(`LIST_TOPICS_BY_SESSION_SQL`).

---

## Object GC CronJob (§3.2 · §8 · M4)

| 필드 | 값 |
|------|-----|
| task id | `aura.tasks.memory.object_gc` (식별용 · JetStream durable **아님**) |
| 실행 | **CronJob** `aura-memory-object-gc-cron` → `/aura-memory-object-gc` (`aura/memory-batch`) |
| 이벤트 | `aura.events.memory.object_gc.done` / `.error` (handler publish) |
| 매니페스트 | [`deploy/k8s/memory-object-gc/`](../../deploy/k8s/memory-object-gc/) · **deployment 없음** |

**정본:** [`object-store-orphan-gc.md`](../../deploy/docs/object-store-orphan-gc.md) · 구현 [`memory-object-gc.md`](../../deploy/docs/memory-object-gc.md)

| 항목 | 규칙 |
|------|------|
| 대상 | `aura-content` · `tenants/{tenant}/refs/` only · grace **90일** · batch **100** |
| 스킵 | PG `metadata.content_ref` live hit · young · archive/bundles |
| GUC | `withTenantTx` → `set_config(..., true)` |
| 멱등 | `object-gc:all:{yyyy-mm-dd}` · DeleteObject 404=OK |
| 코드 | `src/object_gc.rs` · S3 = `crates/aura-s3` · 미리보기 `AURA_OBJECT_GC_DRY_RUN=1` · 삭제 상태 `memory_object_deletions` |

성공 본문 `type: memory.object_gc.done`.

## Archive CronJob (§3.2 · §6.2.2 · §8 · M4)

| 필드 | 값 |
|------|-----|
| task id | `aura.tasks.memory.archive` (식별용 · JetStream durable **아님**) |
| 실행 | **CronJob** `aura-memory-archive-cron` → `/aura-memory-archive` (`aura/memory-batch`) |
| 이벤트 | `aura.events.memory.archived` / `.error` |
| 매니페스트 | [`deploy/k8s/memory-archive/`](../../deploy/k8s/memory-archive/) · **deployment 없음** |

**정본:** [`deploy/docs/memory-archive.md`](../../deploy/docs/memory-archive.md) · 경로 [`object-store-content-ref.md`](../../deploy/docs/object-store-content-ref.md)

| 항목 | 규칙 |
|------|------|
| 대상 | 콜드 `memory_items_episodic_YYYY_MM` only |
| 순서 | 예약 → Put → 다시 읽어 대조 → `refs/` 참조 등록 → (한 트랜잭션) 행 해시 비교 · `archived` · S3 객체 ETag 재확인 · DROP RESTRICT |
| 금지 | Put 전 DROP · CASCADE · Soft-delete-only · 비-episodic 이름 |

성공 본문 `type: memory.archived`. TTL `needs_archive` 핸드오프.

## TTL CronJob (§3.2 · §6.2.2 · M4)

| 필드 | 값 |
|------|-----|
| task id | `aura.tasks.memory.ttl` (식별용 · JetStream durable **아님**) |
| 실행 | **CronJob** `aura-memory-ttl-cron` → `/aura-memory-ttl` (`aura/memory-batch`) |
| 이벤트 | `aura.events.memory.ttl.done` / `.error` |
| 매니페스트 | [`deploy/k8s/memory-ttl/`](../../deploy/k8s/memory-ttl/) · **deployment 없음** |

**정본:** [`deploy/docs/memory-ttl-drop.md`](../../deploy/docs/memory-ttl-drop.md) · 수치 [`memory-ttl-policy.md`](../../deploy/docs/memory-ttl-policy.md)

| kind | 핫 | 액션 |
|------|----|------|
| `short_term` | 14일 | 만료 월 파티션 **DROP RESTRICT** |
| `audit` | 12개월 | 만료 월 파티션 **DROP RESTRICT** |
| `episodic` | 24개월 | 콜드 → **`needs_archive`** (archive 완료·`archived=true` 후에만 DROP) |
| `agent_checkpoints` | 14일 | 만료 행 DELETE. 같은 TX에서 참여자 원장 upsert. 원장 97일. [`checkpoint_ttl.rs`](src/checkpoint_ttl.rs) |

금지: Soft-delete-only · `DROP … CASCADE` · 미허용 테이블명. DDL은 공유 스키마(테넌트 RLS 밖). Pooler host만.

---

## Consolidate (유형 승격) — **DEPRECATED / 퇴역**

유형 승격은 capture topic LTM `persist_capture_result`에 **흡수**. CronJob·제품 subject **퇴역**.  
역사: [`deploy/docs/memory-consolidate-promotion.md`](../../deploy/docs/memory-consolidate-promotion.md) · 라이브러리 `promote.rs` 잔존.  
정본: [`memory-capture-topic-ltm.md`](../../deploy/docs/memory-capture-topic-ltm.md).

| 필드 | 값 |
|------|-----|
| task id | `aura.tasks.memory.consolidate` — **퇴역** |
| 실행 | ~~CronJob~~ **제거** |
| 이벤트 | `aura.events.memory.consolidated` — **deprecated** |

**구 승격 규칙 (참고 only):**

| 항목 | 규칙 |
|------|------|
| 허용 전이 | `short_term`→`episodic` · `episodic`→`long_term` · `episodic`→`semantic` |
| 사유 | `session_boundary` / `recurrence`(evidence_count **≥ 3**) / `llm_extract` / `operator` |
| 금지 | `similarity_only` · reason 누락 · 건너뛰기·역방향 · in-place `UPDATE memory_type` |
| 물리 | `soft_close`(`valid_until`) + `insert_promoted`(`supersedes_id`) — LIST 파티션 · in-place `UPDATE memory_type` 금지 |
| SQL | `promote_once` — LOAD → `SOFT_CLOSE_SQL` → `INSERT_PROMOTED_SQL` (`open_pg_client`) |
| GUC | `withTenantTx` → `set_config('app.tenant_id', $1, true)` |
| Runtime | sync batch bin은 `sqlx_client` **프로세스 수명** tokio Runtime 공유 (쿼리마다 Runtime drop 금지) |

입력: §8 + `payload.from_type` · `to_type` · `reason` · `item_id` · `created_at` · (선택) `evidence_count`/`similarity`.  
성공 본문 `type: memory.consolidated` · `status: accepted`(stub 아님). 원본 행 없음(`source_not_found`) → **`status: noop` HTTP 200**(CronJob 멱등·BackoffLimit 방지). store/embed/recall은 유형을 **승격하지 않는다**.

---

## Recall RPC (§3.3 · §4.2 · M2)

| 필드 | 값 |
|------|-----|
| subject | `aura.rpc.memory.recall` |
| NATS | 공용 `aura-nats-rpc-bridge` · queue `aura-rpc-bridge` · **replicas ≥ 2** |
| Target | Deployment+Service `aura-memory-recall` · **lab replicas=1**(목표≥2) · ns `aura` |
| 트리거 | 브리지 → Service HTTP — **MQT 없음** · **JetStream lag ScaledObject 없음** · **서비스별 `*-rr` 없음** · **Fission Function 아님** |
| 매니페스트 | [`deploy/k8s/memory-recall/`](../../deploy/k8s/memory-recall/) · 브리지 [`deploy/k8s/nats-rpc-bridge/`](../../deploy/k8s/nats-rpc-bridge/) |

요청 envelope: ARCHITECTURE §6.3 (`tenant_id` · `query` · 선택 `types`/`top_k`/`session_id`/`principal_id`).  
핸들러(`aura-memory-recall` / `handlers.rs`): `mode: hybrid_rrf` · `type: memory.recall.done` · `payload.vector`(`used`·`skipped`·`unavailable`·`not_configured`).

| 단계 | 동작 |
|------|------|
| GUC | `withTenantTx` → `set_config('app.tenant_id', $1, true)` → `SET LOCAL hnsw.iterative_scan=relaxed_order` · `ef_search=40` · `max_scan_tuples=20000` |
| `short_term` | HNSW 없이 `ORDER BY created_at DESC` · **최근 14일만**(파티션 DROP과 별개) · **`session_id` 필수**(없으면 생략 — 세션 밖 short_term 금지) · query 필터 없음 · **tenant WHERE 동일 SQL** · 슬롯 예산 기본 4 |
| BM25 | `content_tsv @@ to_tsquery('simple', 'a:* \| b:*')` · `ts_rank_cd` 정렬 · `memory_type IN (episodic,long_term,semantic)` · `valid_until IS NULL` · 범위 = **같은 `principal_id`(세션 무관) 또는 같은 `session_id`의 이름 없는 행** — principal 없으면 세션만, 둘 다 없으면 생략 |
| query 토큰 | 앱에서 생성(`recall::build_tsquery`): 영숫자 토큰 · 한글 **조사·어미 1회 제거**(`평양냉면을`→`평양냉면`) · 2자 미만·불용어 제거 · **접두 OR** 최대 8개. 사용자 문자열을 tsquery 연산자로 넘기지 않는다 |
| 정리 | 현재 질문의 반복(`Q`/`Q: Q`/`Session notes Q`) 제외 · 정규화 내용 중복 제거 · 응답 item에 `source`(`short_term`/`bm25`)·`score` |
| principal | capture가 `principal_id`를 모든 item에 기록(`payload.principal_id` 또는 `principal.id`). recall은 `principal_id` 또는 `principal.id`. 기록 전(principal 없음) 행은 같은 세션에서만 회상 |
| 대화 소유자 | `session_id` 범위는 그 대화가 본인 것이거나 아직 주인이 없을 때만 쓴다(`may_use_session`). 아니면 세션 범위를 뺀다 · 세션 범위로는 이름 없는 행과 본인 행만 읽는다 |
| vector | 질문을 Gateway로 임베딩(1초 제한) · 활성 `model_key` · `(embedding::halfvec(N)) <=> q` · 테넌트·사용자·세션 WHERE **동일 SQL**(앱 post-filter 금지) · 유사도 0.45 미만 제외 · 실패 시 BM25만 ([`memory-embedding.md`](../../deploy/docs/memory-embedding.md)) |
| graph | **walk**(읽기, `graph_walk.rs`) — BM25/vector 시드 → 방어적 1–2홉(visited · per_hop_limit · supernode_degree_cap · 유효 predicate · out+in) · 홉당 쿼리 1회 · 이웃 item은 BM25와 같은 범위 · RRF 분기 weight 0.5 · 실패 시 나머지 유지 ([`memory-graph-traversal.md`](../../deploy/docs/memory-graph-traversal.md) · `GRAPH_*` caps in `lib.rs`) |
| fuse | RRF `k=60` · BM25+vector(+graph weight 0.5) → short_term 블록 앞 + hybrid 나머지 = `top_k` · `source`=찾은 분기(`bm25+graph` 등) |
| 구현 상태 | short_term + BM25 + vector + graph walk + fuse = **live** · `payload.graph`(`state`·`seeds`·`nodes`·`edges`·`depth`·`truncated`) |

`AURA_DATABASE_HOST`는 `aura-pg-pooler`만(RO pooler OK). Agent는 이 RPC만 사용한다(§1 #9).

**Agent 주입 (M2 계약 · 패킹=M3):** recall `items[]`만 프롬프트 슬롯에 넣는다 — short_term / episodic / long_term+semantic 분리, 합계 **2048** 토큰(short **512** / epi **768** / lt+sem **768**), short 아이템 **4** · `top_k` **12**. 원문 전량·`content_ref` 우회 덤프 금지. 수치·금지: [`deploy/docs/agent-inject-contract.md`](../../deploy/docs/agent-inject-contract.md) · 게이트 `check-agent-inject-contract.sh`. `agent_invoke` 패킹 본구현은 M3.

---

## Graph write (§1 #5 · §6.2.4 · M4)

**정본:** [`deploy/docs/memory-graph-write.md`](../../deploy/docs/memory-graph-write.md)

| 항목 | 규칙 |
|------|------|
| 소유 | `svc-memory` `graph` 모듈만 (`memory_nodes`/`memory_edges` INSERT·expire) |
| SQL | `UPSERT_NODE_SQL` · `INSERT_EDGE_SQL` · `EXPIRE_EDGE_SQL`(`valid_until=now()`) |
| 추출 | 구조화 `entities[]`/`edges[]` 또는 휴리스틱 `[[Type:Name]]` · `apply_entity_extraction` |
| 핸들러 | `handle_graph_write_request` → `memory.graph_write.done` · `status: accepted` (`open_pg_client`) |
| walk | 한도 **불변** (depth≤2 · caps · visited) — write가 walk를 바꾸지 않음 |

금지: agent/capture 인라인 SQL · Admin UI · walk 재구현.

---

## 트랜잭션 헬퍼

`aura-tenant-tx` / memory lib — `set_config('app.tenant_id', $1, true)`.  
store·embed·consolidate·graph는 `with_tenant_tx` + `open_pg_client`(sqlx|RecordingClient).  
S3: `s3_env` (`AURA_S3_*` · archive/object_gc CronJob 배선; `crates/aura-s3`).

---

## Commands

```bash
cargo test -p aura-memory
# DDL ensure (apply-product calls it; safe to re-run · refreshes month window ·
# installs daily CronJob aura-memory-partitions-cron = deploy/k8s/memory-partitions)
bash deploy/scripts/apply-memory-ddl.sh
APPLY_MEMORY_DDL_STATIC=1 bash deploy/scripts/apply-memory-ddl.sh
# lab wipe (destructive)
bash deploy/scripts/init-memory.sh --yes
bash deploy/scripts/check-memory-capture.sh
bash deploy/scripts/smoke-memory-capture-retry.sh   # 로컬 PostgreSQL·PgBouncer·nats-server 필요
bash deploy/scripts/check-memory-topic-ltm.sh
# 사실 추출 프롬프트를 실제 모델로 확인 (저장하지 않음)
AURA_LLM_GATEWAY_URL=http://… cargo test -p aura-memory --test facts_model -- --ignored
bash deploy/scripts/check-memory-recall.sh
bash deploy/scripts/check-memory-ttl.sh
bash deploy/scripts/check-memory-consolidate.sh
# consolidate check now asserts CronJob retirement (topic LTM)
bash deploy/scripts/check-memory-graph-write.sh
bash deploy/scripts/check-memory-archive.sh
bash deploy/scripts/smoke-memory-archive-restore.sh   # lab: 아카이브 → 빈 DB 복원 → 비교
bash deploy/scripts/check-object-store-orphan-gc.sh
bash deploy/scripts/check-memory-live-pooler-s3.sh
# lab: TTL·아카이브·GC·참조 가드·erase를 임시 DB + 실제 Pooler로 (제품 DB·버킷 미접촉)
bash deploy/scripts/smoke-memory-lifecycle.sh
bash deploy/scripts/check-memory-control-hardcode.sh
# lab inject E2E (Pooler seed → recall → Gateway)
SMOKE_MEMORY_INJECT_E2E_STATIC=1 bash deploy/scripts/smoke-memory-inject-e2e.sh
bash deploy/scripts/smoke-memory-inject-e2e.sh
# docs: deploy/docs/memory-inject-e2e.md · lab-e2e-suite.md
bash deploy/scripts/build-hardcoded-memory-images.sh
docker build -f services/memory/Dockerfile.capture -t aura/memory-capture:local .
docker build -f services/memory/Dockerfile.recall -t aura/memory-recall:local .
docker build -f services/memory/Dockerfile.batch -t aura/memory-batch:local .
```

---

## 관련 링크

- §2.1 Pooler · §3.2 store/embed/consolidate/ttl/object_gc · §3.3 recall subject · §5 승격 [`deploy/docs/memory-consolidate-promotion.md`](../../deploy/docs/memory-consolidate-promotion.md) · §6.2.2 TTL [`deploy/docs/memory-ttl-drop.md`](../../deploy/docs/memory-ttl-drop.md) · §6.2.4 graph walk [`deploy/docs/memory-graph-traversal.md`](../../deploy/docs/memory-graph-traversal.md) · graph write [`deploy/docs/memory-graph-write.md`](../../deploy/docs/memory-graph-write.md) · 슈퍼노드 [`deploy/docs/memory-graph-supernode-fixture.md`](../../deploy/docs/memory-graph-supernode-fixture.md) · §6.3 hybrid · §8 `content_ref` [`deploy/docs/object-store-content-ref.md`](../../deploy/docs/object-store-content-ref.md) · 고아 GC [`deploy/docs/object-store-orphan-gc.md`](../../deploy/docs/object-store-orphan-gc.md) · Agent 주입 [`deploy/docs/agent-inject-contract.md`](../../deploy/docs/agent-inject-contract.md) · Pooler 스모크 [`deploy/docs/pg-pooler-smoke-plan.md`](../../deploy/docs/pg-pooler-smoke-plan.md)
- ROADMAP M1 store · M2 embed · M2 recall RPC Warm · M2 «recall hybrid RRF» · M2 «Agent 주입 계약» · M2 «Object Store V2.1» · M2 «고아 GC V2.2» · M4 consolidate · M4 graph walk · M4 graph write · M4 슈퍼노드 · M4 ttl · M4 archive · M4 object_gc
