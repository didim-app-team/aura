# Aura deploy setup (M0 bootstrap)

로컬/개발 클러스터에 **NATS JetStream · KEDA · Fission**을 올린다. 계약은 [ARCHITECTURE.md](../ARCHITECTURE.md) §3–§4, 일정은 [ROADMAP.md](../ROADMAP.md) M0.

**경로 분리:** 제품 매니페스트 = [`k8s/`](k8s/) · smoke/로컬 하네스 = [`dev/`](dev/) ([`dev/README.md`](dev/README.md)).  
제품 적용: `bash deploy/scripts/apply-product.sh` (runtime+pooler 이후).  
Fission Environment는 **런타임×계급 공용** — [`k8s/runtime-envs`](k8s/runtime-envs/) (`aura-nodejs-async|sync` · `aura-python-async|sync`, 모두 **poolmgr**). 후속 custom.  
sync RPC: [`k8s/nats-rpc-bridge`](k8s/nats-rpc-bridge/) (**ns `aura`**, deps 포함 이미지) → Router → Sync Function.  
agent/mcp async: [`k8s/nats-task-bridge`](k8s/nats-task-bridge/) → Router (`runtime`→Function). 서비스별 `*-rr`·sync `newdeploy` 상주 금지.  
상시 플랫폼 Gateway·브리지는 **ns `aura`** (`llm-gateway`·NATS·Pooler와 동일). Fission Function/Environment는 **ns `default`**.  
아래 one-shot의 `apply-split-deploy`·`smoke-*`는 **dev/test only**.

**이 문서 범위:** 컨트롤 플레인 설치·스모크 + JetStream 스트림 사전 생성 + async/sync 분리(V0.1) + async MQT echo + V0.3 poison→errorTopic + V0.2 sync Core RR + **V0.4 `AURA_DLQ` ① Term**.  
**후속:** Fission MQT Term 미들웨어 이식 · async 콜드 p95.  
**M1 PG+Pooler:** 제품=CloudNativePG `Pooler`([docs/pg-pooler-smoke-plan.md](docs/pg-pooler-smoke-plan.md) · [`k8s/pg-pooler`](k8s/pg-pooler/)) — `install-pg-pooler.sh` / `check-pg-pooler.sh` / **V1.1** `smoke-pg-pooler.sh`(+ `rls-smoke-fixture.sql`).  
**M1 PG HA 초안:** [docs/pg-ha-pitr-topology.md](docs/pg-ha-pitr-topology.md) · `k8s/pg-pooler/cluster-ha.draft.yaml` · `check-pg-ha.sh` — **RPO ≤ 5m · RTO ≤ 1h**. **M4 드릴(확정):** [docs/pg-pitr-drill.md](docs/pg-pitr-drill.md) · `check-pg-pitr-drill.sh` · lab-1 실측 충족. **M5 캘린더:** [docs/pg-pitr-drill-calendar.md](docs/pg-pitr-drill-calendar.md) · `check-pg-pitr-drill-calendar.sh`.  
**백업·복구:** [docs/backup-restore.md](docs/backup-restore.md) — 암호화 백업 파일 · 빈 환경 복구 · 자동 백업은 꺼 둠.

## 전제

| 항목 | 값 |
|------|-----|
| Kubernetes | ≥ 1.32 (Fission 1.27) |
| Helm | v3+ (`kubectl` 포함) |
| 클러스터 권한 | cluster-admin (CRD·NS 생성) |
| 핀 버전 | NATS image `nats:2.15.3-alpine` · KEDA chart `2.20.2` · Fission `1.27.0` · RustFS `1.0.7` · CNPG chart `0.29.2` · PG major **16** |
| 시크릿 | 랩 `secrets_ref`=K8s Secret([`docs/secrets-k8s-ref.md`](docs/secrets-k8s-ref.md)) · **etcd encryption at rest** 켜기(운영) |
| 저장 암호화 | PostgreSQL · RustFS · NATS JetStream 볼륨을 **암호화 디스크**에 둔다(운영 · 클러스터 설정 · 제품 YAML 비포함). 백업 파일은 `age` 암호화 — [ARCHITECTURE §9.3](../ARCHITECTURE.md#93-gdpr--잊힐-권리) |

KEDA는 Fission 1.27이 빌드·검증한 **2.20.x**를 쓴다(2.21로 올리지 말 것).
업그레이드·보류·poolmgr 완화 정본: [`docs/infra-version-pins.md`](docs/infra-version-pins.md) · [`docs/fission-poolmgr-leak-mitigation.md`](docs/fission-poolmgr-leak-mitigation.md).
[Compatibility](https://fission.io/docs/installation/compatibility/).

## 한 방에 설치 + 스모크

```bash
bash deploy/scripts/install-runtime.sh
bash deploy/scripts/smoke-runtime.sh
bash deploy/scripts/smoke-streams.sh
bash deploy/scripts/apply-split-deploy.sh
bash deploy/scripts/smoke-split-deploy.sh
bash deploy/scripts/smoke-async-mqt.sh
bash deploy/scripts/smoke-async-poison.sh
bash deploy/scripts/smoke-sync-rpc.sh
```

| 단계 | 구현 |
|------|------|
| NATS JetStream + monitor `:8222` | Kustomize [`deploy/k8s/base`](k8s/base/) → ns `aura`, 클러스터 안에서만(`ClusterIP`) · 실행 중인 TLS 모드 유지 |
| KEDA | Helm `kedacore/keda` `2.20.2` → ns `keda` |
| Fission | CRDs(`kubectl create` 또는 **server-side apply**) + Helm `fission-charts/fission-all` `1.27.0`, **`mqt_keda.enabled=true`**, **`internalAuth.enabled=false`** (stock KEDA connector는 HMAC 미서명 → router-internal 401) → ns `fission` |
| Streams | `ensure-streams.sh` (nats-box) — `AURA_TASKS` WorkQueue · `AURA_EVENTS` Limits 90d · `AURA_DLQ` Limits |
| task-bridge consumers | `ensure-task-bridge-consumers.sh` — durable `aura_task_bridge_*` · **AckWait=150s** · MaxDeliver=5 |
| Split deploy (V0.1, **dev smoke**) | [`dev/k8s/async-smoke`](dev/k8s/async-smoke/) MQT `minReplicaCount=0` · [`dev/k8s/sync-smoke`](dev/k8s/sync-smoke/) `newdeploy` `MinScale≥2` (MQT/ScaledObject 없음) |
| Async echo | Package `echo.js` · topic `aura.tasks.smoke` → `respTopic`/`errorTopic` · `smoke-async-mqt.sh` |
| Async poison (V0.3) | `maxRetries`→`errorTopic` + consumer `MaxDeliver=5` · `ensure-async-consumer.sh` · `smoke-async-poison.sh` |
| Sync Core RR (V0.2) | Deployment `aura-rpc-smoke-rr` replicas≥2 · subject `aura.rpc.smoke` · queue `aura-rpc-smoke` · `smoke-sync-rpc.sh` |

Fission CRD OpenAPI가 커서 client-side `kubectl apply`의 `last-applied-configuration` 한도(262144)에 걸릴 수 있다. `install-runtime.sh`는 create 실패 시 `--server-side --force-conflicts`로 재시도한다.

위 스모크 중 `apply-split-deploy.sh`가 만드는 것(`aura-rpc-smoke-rr` · async MQT)은 평문으로만 붙는다. mTLS만 받는 NATS에서는 쓰지 못한다([`docs/nats-mtls-secrets.md`](docs/nats-mtls-secrets.md)).

## 분리 배포 이름 (V0.1)

두 계급을 **별 디렉터리·별 라벨**로 둔다. 동일 Deployment/Function에 scale-to-zero(0)와 Warm(≥2)을 섞지 않는다.

| 계급 | 경로 | Function | 스케일 | 라벨 |
|------|------|----------|--------|------|
| async MQT | `deploy/dev/k8s/async-smoke/` | `aura-tasks-smoke` | MQT `minReplicaCount=0` (Fission가 KEDA ScaledObject 생성) | `aura.runtime/class=async` |
| sync Warm | `deploy/dev/k8s/sync-smoke/` | `aura-rpc-smoke` (+ RR `aura-rpc-smoke-rr`) | Function `newdeploy` `MinScale=2` · **Core RR Deployment replicas≥2** (§4.3) | `aura.runtime/class=sync` |

| 이름 | 값 | 비고 |
|------|-----|------|
| pull consumer | `aura_tasks_smoke` | MQT `metadata.consumer` · stream `AURA_TASKS` · topic `aura.tasks.smoke` |
| resp / error | `aura.events.tasks.smoke.done` / `aura.events.tasks.smoke.error` | MQT `respTopic` / `errorTopic` |
| DLQ subject | `aura.dlq.tasks.dlq_term_smoke` (스모크) / `aura.dlq.tasks.smoke` (예약) | 적재 경로 **① Term** (`smoke-dlq-term.sh`); Advisory 비채택 |
| MaxDeliver | `5` | durable `aura_tasks_smoke` — `ensure-async-consumer.sh` (V0.3) |
| RPC subject | `aura.rpc.smoke` | Core Request-Reply — **스트림/MQT 없음** |
| RPC queue-group | `aura-rpc-smoke` | Deployment `aura-rpc-smoke-rr` 기동 시 `nats reply -q` |
| RPC responder | `aura-rpc-smoke-rr` | replicas **≥2**; body `{type:rpc.smoke.done,echo:Request}` |

정적 게이트(클러스터 불필요) + 클러스터 관측:

```bash
bash deploy/scripts/check-split-deploy.sh   # MQT 이름표 + echo.js == Package literal
bash deploy/scripts/apply-split-deploy.sh
bash deploy/scripts/smoke-split-deploy.sh
bash deploy/scripts/smoke-async-mqt.sh      # live: pub → done / fail → error
bash deploy/scripts/smoke-async-poison.sh   # V0.3: fail+bad JSON → errorTopic; MaxDeliver; settle
bash deploy/scripts/smoke-sync-rpc.sh       # V0.2: Core RR Warm + scale-0 No Responders
bash deploy/scripts/smoke-dlq-term.sh       # V0.4: MaxDeliver → Term → AURA_DLQ (path ①)
```

`aura.tasks.smoke` echo: 성공 JSON은 `aura.events.tasks.smoke.done`에 `{id,type:tasks.smoke.done,echo}`; `{"aura_smoke":"fail"}` 또는 잘못된 JSON은 MQT `maxRetries` 후 `aura.events.tasks.smoke.error`에 잔존하고 consumer는 settle(acks/redelivered/unprocessed=0).  
`aura.rpc.smoke` Core RR: Warm 응답 `{type:rpc.smoke.done,echo}`; responders `replicas=0`이면 즉시 No Responders.  
`AURA_DLQ` 적재: **① handler Term** (`smoke-dlq-term.sh`); JetStream 자동 이관·Advisory(②) 아님.

## 엔드포인트 (클러스터)

| 용도 | 주소 |
|------|------|
| NATS client | `nats://nats.aura.svc.cluster.local:4222` (밖에서는 `kubectl -n aura port-forward svc/nats 4222`) |
| NATS monitor (`/jsz`, KEDA scaler) | `nats.aura.svc.cluster.local:8222` |
| Fission | ns `fission` (router/executor/storagesvc/`mqtrigger-keda`) |

후속 MQT metadata 예:

- `natsServer=nats://nats.aura.svc.cluster.local:4222`
- `natsServerMonitoringEndpoint=nats.aura.svc.cluster.local:8222`

## 스모크 합격 기준

`smoke-runtime.sh` exit 0:

- `aura/nats` StatefulSet Ready, `/healthz`·`/jsz` OK
- `keda` operator·metrics-apiserver Ready, `scaledobjects.keda.sh` CRD
- `fission` router·executor·storagesvc·**mqtrigger-keda** Ready

`smoke-streams.sh` exit 0 (ARCHITECTURE §3):

| 스트림 | retention | subjects |
|--------|-----------|----------|
| `AURA_TASKS` | WorkQueue | `aura.tasks.>` |
| `AURA_EVENTS` | Limits, max-age 90d | `aura.events.>` |
| `AURA_DLQ` | Limits | `aura.dlq.>` |

스트림만 재생성·검증:

```bash
bash deploy/scripts/ensure-streams.sh   # idempotent
bash deploy/scripts/smoke-streams.sh
```

### Async MQT echo (`aura.tasks.smoke`)

```bash
bash deploy/scripts/apply-split-deploy.sh   # (재)적용 — Package literal = echo.js
bash deploy/scripts/smoke-async-mqt.sh      # publish → resptopic echo
```

| 항목 | 값 |
|------|-----|
| 본문 | `deploy/dev/k8s/async-smoke/echo.js` — request body echo (2xx → `respTopic`) |
| in | `aura.tasks.smoke` (`AURA_TASKS`) |
| out | `aura.events.tasks.smoke.done` (`AURA_EVENTS`) |
| error | `aura.events.tasks.smoke.error` |

### Async poison / V0.3 (`errortopic` 우선)

```bash
bash deploy/scripts/ensure-async-consumer.sh   # consumer MaxDeliver=5
bash deploy/scripts/smoke-async-poison.sh      # bad JSON + fail → errorTopic; settle
```

| 항목 | 값 |
|------|-----|
| JetStream | consumer `aura_tasks_smoke` **MaxDeliver=5** (무한 재전달 금지) |
| MQT | `maxRetries: 3` 후 `errorTopic` |
| 증거 | `aura.events.tasks.smoke.error` 잔존 + consumer unprocessed/acks=0 |
| `AURA_DLQ` | V0.3 슬라이스에서는 **미적재가 정상** (errorTopic 잔존만). 적재는 V0.4 |

### `AURA_DLQ` Term / V0.4 (path ①)

```bash
bash deploy/scripts/smoke-dlq-term.sh      # MaxDeliver → Term → aura.dlq.>
```

| 항목 | 값 |
|------|-----|
| 경로 | **①** 마지막 delivery에서 payload 확보 → `AURA_DLQ` publish → `Term()` |
| 비채택 | ② Advisory 구독 이관 · JetStream 자동 이관 |
| 스모크 subject | `aura.tasks.dlq_term_smoke` → `aura.dlq.tasks.dlq_term_smoke` |
| consumer | 전용 durable `aura_dlq_term_smoke` (MQT `aura_tasks_smoke` 비침범) |
| errorTopic | V0.3과 **병행·비충돌** (본 스모크는 errorTopic 미사용) |
| Replay (M5) | [`docs/dlq-replay.md`](docs/dlq-replay.md) · `dlq-replay.sh` · `check-dlq-replay.sh` — dry-run/confirm · 자동 루프 금지 |

### Sync Core RR / V0.2 (`aura.rpc.smoke`)

```bash
bash deploy/scripts/apply-split-deploy.sh   # includes aura-rpc-smoke-rr
bash deploy/scripts/smoke-sync-rpc.sh       # Warm RR · scale-0 No Responders · HA
```

| 항목 | 값 |
|------|-----|
| 응답자 | Deployment `aura-rpc-smoke-rr` (nats-box `nats reply -q aura-rpc-smoke`) |
| subject / queue | `aura.rpc.smoke` / `aura-rpc-smoke` |
| Warm | replicas **≥2**; 응답 `{type:rpc.smoke.done,echo:<request>}` |
| 회귀 | replicas→0 → **No Responders**; 복구 후 RR 재성공 |
| Fission Function | `aura-rpc-smoke` newdeploy MinScale≥2 — Warm Pool 불변(V0.1); NATS 구독은 Deployment |
| MQT / lag | **미연결** |

**하지 않음(후속):** Fission MQT에 Term 미들웨어 이식(프로덕션 consumer).

### PG + Pooler / V1.1 (`set_config` + RLS)

```bash
bash deploy/scripts/install-pg-pooler.sh   # CNPG operator + aura-pg + Pooler
bash deploy/scripts/check-pg-pooler.sh     # static: transaction + pooler-only DSN
SMOKE_PG_POOLER_STATIC=1 bash deploy/scripts/smoke-pg-pooler.sh  # (d) + fixture gate
bash deploy/scripts/smoke-pg-pooler.sh     # live (a)–(c) via aura-pg-pooler Service
```

| 항목 | 값 |
|------|-----|
| 픽스처 | `deploy/k8s/pg-pooler/rls-smoke-fixture.sql` (`FORCE ROW LEVEL SECURITY`) |
| 테넌트 GUC | 매 트랜잭션 `SELECT set_config('app.tenant_id', $1, true)` |
| 합격 | 풀 재사용 후 타 테넌트 미노출; `set_config(..., false)` 경로 없음 |

### memory_items 파티션 + RLS (M1)

```bash
bash deploy/scripts/check-memory-items.sh              # static: LIST + RANGE parents + FORCE RLS
SMOKE_MEMORY_ITEMS_STATIC=1 bash deploy/scripts/smoke-memory-items.sh
bash deploy/scripts/smoke-memory-items.sh              # live via pooler: seed months + RLS
```

| 항목 | 값 |
|------|-----|
| DDL | `deploy/sql/memory_items.sql` — LIST(`memory_type`); short_term/episodic → 월 RANGE; long_term/semantic 리프 · **제품 적용** = `apply-memory-ddl.sh`(ensure · `apply-product.sh` 경유; 월 파티션 = `memory_partitions_ensure.sql`) · 랩 wipe = `init-memory.sh --yes` |
| RLS | `FORCE` + `tenant_id::text = current_setting('app.tenant_id', true)` |
| 시드 월 | smoke가 UTC prev/current/next 월 파티션 ATTACH |
| TTL | 핫/DROP 수치 = [`docs/memory-ttl-policy.md`](docs/memory-ttl-policy.md) · job = [`docs/memory-ttl-drop.md`](docs/memory-ttl-drop.md) |
| Non-goals | embeddings · `svc-memory` store 본문 · live DROP 스모크(클러스터 적용 시) |

### memory_audit 월 RANGE + RLS (M1)

```bash
bash deploy/scripts/check-memory-audit.sh              # static: RANGE(created_at) + FORCE RLS
SMOKE_MEMORY_AUDIT_STATIC=1 bash deploy/scripts/smoke-memory-audit.sh
bash deploy/scripts/smoke-memory-audit.sh              # live via pooler: seed months + RLS
```

| 항목 | 값 |
|------|-----|
| DDL | `deploy/sql/memory_audit.sql` — `PARTITION BY RANGE (created_at)`; PK `(id, created_at)` |
| RLS | `FORCE` + `tenant_id::text = current_setting('app.tenant_id', true)` |
| 시드 월 | smoke가 UTC prev/current/next 월 파티션 ATTACH |
| TTL | audit 핫 **12개월** — [`docs/memory-ttl-policy.md`](docs/memory-ttl-policy.md) · DROP [`docs/memory-ttl-drop.md`](docs/memory-ttl-drop.md) |
| 기록 | svc-memory store/embed/graph/topic/chat 쓰기와 같은 TX — [`services/memory/DESIGN.md`](../services/memory/DESIGN.md) |
| Non-goals | soft delete · `memory_items` FK · embeddings · capture/agent 직접 INSERT |

### memory_nodes / memory_edges + RLS + edge indexes (M1)

```bash
bash deploy/scripts/check-memory-nodes-edges.sh              # static: tables + FORCE RLS + out/in indexes
bash deploy/scripts/check-memory-graph-traversal.sh          # static: partial indexes + 순회 한도 DESIGN
bash deploy/scripts/check-memory-graph-supernode.sh        # static: hub ≫ cap → bounded walk (no cluster)
SMOKE_MEMORY_NODES_EDGES_STATIC=1 bash deploy/scripts/smoke-memory-nodes-edges.sh
bash deploy/scripts/smoke-memory-nodes-edges.sh              # live via pooler: RLS + indexes
```

| 항목 | 값 |
|------|-----|
| DDL | `deploy/sql/memory_nodes_edges.sql` — nodes UNIQUE(tenant,type,name); edges FK→nodes + self-loop CHECK; `idx_memory_edges_out`/`in` partial(`valid_until IS NULL`) |
| RLS | `FORCE` + `tenant_id::text = current_setting('app.tenant_id', true)` (양 테이블) |
| 순회 한도·walk | [`docs/memory-graph-traversal.md`](docs/memory-graph-traversal.md) · `services/memory/src/graph_walk.rs` (M4) |
| 슈퍼노드 픽스처 | [`docs/memory-graph-supernode-fixture.md`](docs/memory-graph-supernode-fixture.md) · `check-memory-graph-supernode.sh` |
| Non-goals | embeddings · live apply |

### memory_embeddings LIST(model_key) + halfvec HNSW (M1)

```bash
bash deploy/scripts/check-memory-embeddings.sh              # static: LIST + undimensioned halfvec + generation DESIGN
SMOKE_MEMORY_EMBEDDINGS_STATIC=1 bash deploy/scripts/smoke-memory-embeddings.sh
bash deploy/scripts/smoke-memory-embeddings.sh              # live via pooler: fixture ATTACH → switch → DETACH
```

| 항목 | 값 |
|------|-----|
| DDL | `deploy/sql/memory_embeddings.sql` — LIST(`model_key`); 부모 `halfvec` (typemod 없음); `memory_type` CHECK로 short_term 제외 |
| RLS | `FORCE` + `tenant_id::text = current_setting('app.tenant_id', true)` |
| 세대 교체 | [`docs/memory-embeddings-generation.md`](docs/memory-embeddings-generation.md) — ATTACH → active 전환 → DETACH |
| 활성 핀 | [`docs/memory-embedding-active.md`](docs/memory-embedding-active.md) — `BAAI/bge-m3` / `1` / `1024` · `check-memory-embedding-active.sh` |
| 스모크 | fixture `fixture:v1`/`v2` · dims=3 only (≠ production `AURA_EMBEDDING_*`); Cluster에 pgvector 필요 |
| Non-goals | TEI 매니페스트 · HF digest 핀 · HNSW 왜곡 픽스처 · `svc-memory` store |

### short_term embed 가드 + iterative_scan / ef_search (M1)

```bash
bash deploy/scripts/check-memory-embed-guard.sh              # static: DDL CHECK + DESIGN numbers
SMOKE_MEMORY_EMBED_GUARD_STATIC=1 bash deploy/scripts/smoke-memory-embed-guard.sh
bash deploy/scripts/smoke-memory-embed-guard.sh              # live via pooler: short_term reject + undim HNSW fail + GUCs
```

| 항목 | 값 |
|------|-----|
| 문서 | [`docs/memory-embed-guard-iterative-scan.md`](docs/memory-embed-guard-iterative-scan.md) |
| DDL | `memory_embeddings.memory_type` CHECK — `short_term` 제외 |
| GUC | `iterative_scan=relaxed_order` · `ef_search=40` · `max_scan_tuples=20000` · pgvector **≥0.8** |
| Non-goals | 생산 dims · store/recall 본구현 (왜곡 픽스처는 아래) |

### 멀티테넌트 HNSW 왜곡 픽스처 (M1)

```bash
bash deploy/scripts/check-memory-hnsw-multitenant.sh              # static: DESIGN A/B · ON≥1/OFF · T1/T2
SMOKE_MEMORY_HNSW_MT_STATIC=1 bash deploy/scripts/smoke-memory-hnsw-multitenant.sh
bash deploy/scripts/smoke-memory-hnsw-multitenant.sh              # live via pooler: A=2000 B=2 L2 · OFF=0 · ON≥1
```

| 항목 | 값 |
|------|-----|
| 문서 | [`docs/memory-hnsw-multitenant-fixture.md`](docs/memory-hnsw-multitenant-fixture.md) |
| 픽스처 | `hnsw_mt_fixture` · dims=3 · **halfvec_l2** · A=2000 · B=2 · `LIMIT 10` |
| 합격 | ON(`relaxed_order`) B≥1 · OFF B=0; 실패 시 T1/T2(§6.2.3) |
| 갭 | 생산 cosine 왜곡 ON 미달 → 재실측/T1/T2 후보 (스키마 미적용) |
| Non-goals | 생산 dims · T1/T2 스키마 구현 · `svc-memory` store · cosine→L2 교체 |

### 활성 AURA_EMBEDDING_* 핀 (M1 · TEI/store 비범위)

```bash
bash deploy/scripts/check-memory-embedding-active.sh   # doc gate: BAAI/bge-m3 · version=1 · dims=1024
```

| 항목 | M1 고정 |
|------|---------|
| 문서 | [`docs/memory-embedding-active.md`](docs/memory-embedding-active.md) |
| MODEL / VERSION / DIMS | `BAAI/bge-m3` / `1` / `1024` (`model_key=BAAI/bge-m3:1`) |
| TTL | [`docs/memory-ttl-policy.md`](docs/memory-ttl-policy.md) (14d/24mo/12mo · 재고정 아님) |

### svc-memory (Rust · capture inline · recall Deployment · batch CronJob)

```bash
bash deploy/scripts/check-memory-capture.sh
bash deploy/scripts/check-memory-recall.sh
bash deploy/scripts/check-memory-ttl.sh
bash deploy/scripts/check-memory-consolidate.sh
bash deploy/scripts/check-memory-archive.sh
bash deploy/scripts/check-object-store-orphan-gc.sh
bash deploy/scripts/check-memory-control-hardcode.sh
bash deploy/scripts/build-hardcoded-memory-images.sh
```

| 항목 | 값 |
|------|-----|
| DESIGN | [`../services/memory/DESIGN.md`](../services/memory/DESIGN.md) |
| 런북 | [`docs/memory-control-hardcode.md`](docs/memory-control-hardcode.md) · [`docs/memory-capture-inline-pipeline.md`](docs/memory-capture-inline-pipeline.md) · [`docs/memory-batch-cronjobs.md`](docs/memory-batch-cronjobs.md) |
| capture | Deployment `aura-memory-capture` · 이미지 `aura/memory-capture` · JetStream `aura.tasks.memory.capture` · inline extract→embed→store · **replicas=1** |
| recall | Deployment+Service `aura-memory-recall` · 이미지 `aura/memory-recall` · rpc-bridge → Service HTTP · lab **replicas=1** |
| batch | CronJob only (`ttl`/`archive`/`object_gc`/`embed`) · 이미지 `aura/memory-batch` · **상시 Deployment 없음** · UTC 일 1회(embed만 매시 · [`docs/memory-embedding.md`](docs/memory-embedding.md)) |
| store/embed | 단독 Deployment **퇴역** (capture in-process 모듈) |
| 테넌트 GUC | `crates/aura-tenant-tx` · `set_config('app.tenant_id', $1, true)` |
| Non-goals | live sqlx UPSERT · Fission MQT for memory · NATS 스케줄러 |

### Agent 주입 계약 (M2 수치 고정 · 패킹 비범위)

```bash
bash deploy/scripts/check-agent-inject-contract.sh   # doc gate: slots + 2048/512/768/768 + recall-only
```

| 항목 | M2 고정 |
|------|---------|
| 문서 | [`docs/agent-inject-contract.md`](docs/agent-inject-contract.md) |
| 소스 | `aura.rpc.memory.recall` `items[]`만 · 원문/`content_ref` 덤프 금지 |
| 토큰 | 합 **2048** · short_term **512** · episodic **768** · long_term+semantic **768** |
| 아이템 | short_term **4** · `top_k` **12** |
| 구현 | 패킹=`agent_invoke` M3 (`services/agent-invoke` · `packRecallItems`) |

### `agent_invoke` MQT · 스트림 프레임 (M3)

```bash
bash deploy/scripts/check-agent-invoke.sh   # DESIGN + MQT + stream frames + selftest (no cluster)
```

| 항목 | M3 고정 |
|------|---------|
| 문서 | [`docs/agent-invoke-mqt.md`](docs/agent-invoke-mqt.md) · [`../services/agent-invoke/DESIGN.md`](../services/agent-invoke/DESIGN.md) |
| topic / consumer | `aura.tasks.agent.invoke` / `aura_agent_invoke` |
| resp / error | `aura.events.agent.invoke.done` / `aura.events.agent.invoke.error` |
| 스트림 | Core `aura.stream.<run_id>` — `run.started` / `token` / `tool.*` / `run.completed` |
| RPC | resolve · recall · mcp.tool (injectable; live RR 후속) |
| 매니페스트 | `k8s/agent-invoke/` · `minReplicaCount=0` |
| Non-goals | Fair Queue · live LLM Gateway · live NATS Core publisher (Gateway SSE → 아래 절) |

### `agent_checkpoints` 예외 테이블 DDL (M3 · §6)

```bash
bash deploy/scripts/check-agent-checkpoints.sh   # DDL + FORCE RLS + ownership doc (no cluster)
```

| 항목 | M3 고정 |
|------|---------|
| 문서 | [`docs/agent-checkpoints.md`](docs/agent-checkpoints.md) · [`../services/agent-invoke/DESIGN.md`](../services/agent-invoke/DESIGN.md) |
| DDL | [`sql/agent_checkpoints.sql`](sql/agent_checkpoints.sql) — FORCE RLS · UNIQUE`(tenant_id, run_id, seq)` · kind `turn`/`tool`/`final` |
| 쓰기 | **`agent_invoke`만** (Zero Direct Write 예외) · Pooler + `set_config(..., true)` |
| DB 계정 | `aura_agent` · `ensure-agent-checkpoint-dsn.sh`(DDL 다음 · 제품 적용에 포함) · `smoke-agent-db-role.sh` |
| 보존 | 체크포인트 14일 · 참여자 원장 97일 · [`docs/agent-checkpoints.md`](docs/agent-checkpoints.md) · TTL [`docs/memory-ttl-drop.md`](docs/memory-ttl-drop.md) |
| Non-goals | 라이브 apply 필수 |

### `aura.rpc.control.resolve` 브리지 · Warm Core RR (M3)

```bash
bash deploy/scripts/check-control-resolve-bridge.sh   # DESIGN + poolmgr + shared bridge + selftest (no cluster)
```

| 항목 | M3 고정 |
|------|---------|
| 문서 | [`docs/control-resolve-bridge.md`](docs/control-resolve-bridge.md) · [`../services/control/DESIGN.md`](../services/control/DESIGN.md) · wire [`docs/svc-control-resolve.md`](docs/svc-control-resolve.md) |
| sync | `aura.rpc.control.resolve` · NATS=`aura-nats-rpc-bridge` · Function `aura-control-resolve` **poolmgr** |
| 매니페스트 | `k8s/control-resolve/` + `k8s/nats-rpc-bridge/` (**MQT 없음**) |
| PG | 의도=Pooler + `set_config(..., true)` · **라이브 SELECT 배선 Non-goal** (injectable) |
| Non-goals | HTTP admin · live Pooler client · sandbox egress · 서비스별 `*-rr` |

### `aura.rpc.control.resolve` (M3 · sync Function + 공용 브리지)

```bash
bash deploy/scripts/check-control-resolve-bridge.sh   # DESIGN + poolmgr bridge selftest (no cluster)
bash deploy/scripts/check-svc-control-resolve.sh      # DDL + resolve wire (no cluster)
```

| 항목 | M3 고정 |
|------|---------|
| 문서 | [`docs/control-resolve-bridge.md`](docs/control-resolve-bridge.md) · [`docs/svc-control-resolve.md`](docs/svc-control-resolve.md) · [`../services/control/DESIGN.md`](../services/control/DESIGN.md) |
| sync | `aura.rpc.control.resolve` · 공용 bridge queue `aura-rpc-bridge` · Deployment Service HTTP |
| 매니페스트 | [`k8s/control-resolve/`](k8s/control-resolve/) · [`k8s/nats-rpc-bridge/`](k8s/nats-rpc-bridge/) — **MQT 없음** |
| handler | `aura-control` Rust · StubPooler / injectable lookup |
| PG | Pooler + `set_config(..., true)` **의도만** (라이브 SELECT Non-goal) |
| Non-goals | HTTP admin 본구현 · live Pooler 배선 · tenants/ACL · `*-rr` |

### `mcp_invoke` 이원화 · MQT + RPC (M3)

```bash
bash deploy/scripts/check-mcp-invoke-dual.sh   # DESIGN + MQT + RPC Warm≥2 + selftest (no cluster)
bash deploy/scripts/check-mcp-streamable-http.sh   # Streamable HTTP adapter + selftest (no live network)
bash deploy/scripts/check-mcp-bundle-isolation.sh  # 격리 정책 (doc-only)
bash deploy/scripts/check-egress-block-verify.sh   # NP·Environment 권한 + offline simulator
bash deploy/scripts/check-llm-gateway.sh          # LLM Gateway 최소 + Function egress guard (no cluster)
bash deploy/scripts/check-llm-gateway-fallback-billing.sh  # Fallback 모델 + 테넌트 과금 대시보드 (no live provider)
bash deploy/scripts/check-llm-gateway-router.sh   # aura-auto 휴리스틱 콘텐츠 라우터 (no live provider)
bash deploy/scripts/check-llm-gateway-cache.sh    # exact-match cache · TTL 300s · optional Aura Valkey L2
bash deploy/scripts/check-llm-gateway-budget.sh   # tenant hard $ budget (max_budget+budget_duration → 402)
bash deploy/scripts/check-llm-gateway-nopsy-hop.sh  # sibling ../nopsy 실제 nopsy-gateway 홉 (CI SKIP)
bash deploy/scripts/check-high-risk-tenant-nodepool.sh  # 고위험 RuntimeClass=kata + 전용 노드풀 정책 (no live pool)
bash deploy/scripts/check-dlq-replay.sh                 # DLQ Replay 런북 + plan selftest (no live NATS)
bash deploy/scripts/check-nats-mtls-secrets.sh  # NATS mTLS overlay + secrets mask/TTL cache (no live cert)
bash deploy/scripts/check-otel-function-nats-pg.sh  # OTel Function·NATS·PG attrs + allowlist (no live collector)
bash deploy/scripts/check-compliance-erase.sh       # compliance.erase (개인정보 파기)
bash deploy/scripts/check-service-rust-phase0.sh    # Rust Phase 0 workspace · envelope/mTLS · clippy (live NATS optional)
```

| 항목 | M3 고정 |
|------|---------|
| 문서 | [`docs/mcp-invoke-dual.md`](docs/mcp-invoke-dual.md) · [`docs/mcp-streamable-http.md`](docs/mcp-streamable-http.md) · [`docs/mcp-bundle-isolation.md`](docs/mcp-bundle-isolation.md) · [`docs/external-rag-mcp.md`](docs/external-rag-mcp.md) · [`docs/egress-block-verify.md`](docs/egress-block-verify.md) · [`docs/llm-gateway.md`](docs/llm-gateway.md) · [`docs/nats-mtls-secrets.md`](docs/nats-mtls-secrets.md) · [`docs/otel-function-nats-pg.md`](docs/otel-function-nats-pg.md) · [`../services/mcp-invoke/DESIGN.md`](../services/mcp-invoke/DESIGN.md) · [`../services/llm-gateway/DESIGN.md`](../services/llm-gateway/DESIGN.md) · [`../services/otel/DESIGN.md`](../services/otel/DESIGN.md) |
| async | `aura.tasks.mcp.invoke` / `aura_mcp_invoke` → `aura.events.mcp.invoke.done`/`error` |
| sync | `aura.rpc.mcp.tool` · NATS=`aura-nats-rpc-bridge` · Function `aura-mcp-invoke-rpc` **poolmgr** |
| 매니페스트 | `k8s/mcp-invoke/` (MQT) · `k8s/mcp-invoke-rpc/` (poolmgr; **MQT 없음**) · `k8s/nats-rpc-bridge/` · `k8s/sandbox-egress/` · `k8s/llm-gateway/` |
| PG | **금지** (Zero Direct Write) |
| 격리 | 비root·seccomp Environment · `default` 전체 Egress deny-default (`apply-sandbox-egress.sh` · `smoke-sandbox-egress.sh`) ([`docs/mcp-bundle-isolation.md`](docs/mcp-bundle-isolation.md)) · 차단 검증 ([`docs/egress-block-verify.md`](docs/egress-block-verify.md)) · M5 고위험=`kata`+전용 노드풀 ([`docs/high-risk-tenant-nodepool.md`](docs/high-risk-tenant-nodepool.md) · `check-high-risk-tenant-nodepool.sh`) |
| LLM | Function → `aura-llm-gateway`만 ([`docs/llm-gateway.md`](docs/llm-gateway.md) · `check-llm-gateway.sh`) · M5 Fallback/과금 [`docs/llm-gateway-fallback-billing.md`](docs/llm-gateway-fallback-billing.md) · `check-llm-gateway-fallback-billing.sh` · M5.1 라우터 [`docs/llm-gateway-router.md`](docs/llm-gateway-router.md) · `check-llm-gateway-router.sh` · M5 exact-match cache [`docs/llm-gateway-cache.md`](docs/llm-gateway-cache.md) · `check-llm-gateway-cache.sh` · M5 hard $ budget [`docs/llm-gateway-budget.md`](docs/llm-gateway-budget.md) · `check-llm-gateway-budget.sh` · `aura + nopsy` 홉 [`docs/llm-gateway.md`](docs/llm-gateway.md) · `check-llm-gateway-nopsy-hop.sh` |
| NATS TLS | overlay [`k8s/nats-mtls/`](k8s/nats-mtls/) · 인증서 `nats-certs.sh` · 전환 절차·mask/TTL [`docs/nats-mtls-secrets.md`](docs/nats-mtls-secrets.md) · `check-nats-mtls-secrets.sh` |
| OTel (M4) | Function·NATS·PG attrs + mask [`docs/otel-function-nats-pg.md`](docs/otel-function-nats-pg.md) · `check-otel-function-nats-pg.sh` · [`../services/otel/`](../services/otel/) |
| erase (M4) | 개인정보 파기 [`docs/compliance-erase.md`](docs/compliance-erase.md) · `check-compliance-erase.sh` · [`../services/compliance/`](../services/compliance/) · `k8s/compliance-erase/` |
| Non-goals | CNI FQDN/egress-proxy **라이브 프로브** · live provider 키 CI · SPA 과금 UI · live NATS SDK · full MCP initialize (Streamable HTTP client: `streamable-http.js`) · **live cert apply CI 필수** (mTLS 매니페스트·selftest만) · **OTel Collector live apply CI 필수** |

### Gateway · `run_id` · SSE/WS · principal (M3)

```bash
bash deploy/scripts/check-gateway-sse-ws.sh   # DESIGN + Deployment≥2 + principal/SSE selftest (no cluster)
SMOKE_GATEWAY_AGENT_INVOKE_STATIC=1 bash deploy/scripts/smoke-gateway-agent-invoke.sh
bash deploy/scripts/smoke-gateway-agent-invoke.sh   # lab E2E via aura-gateway.aura.svc.cluster.local:8080
```

| 항목 | M3 고정 |
|------|---------|
| 문서 | [`docs/gateway-sse-ws.md`](docs/gateway-sse-ws.md) · [`docs/gateway-agent-invoke-e2e.md`](docs/gateway-agent-invoke-e2e.md) · [`../services/gateway/DESIGN.md`](../services/gateway/DESIGN.md) |
| 제출 | `POST /v1/agent/invoke` → UUIDv7 `run_id` → `aura.tasks.agent.invoke` |
| 브리지 | SSE `GET /v1/runs/:run_id/events` · WS `…/ws` · exact `aura.stream.<run_id>` |
| 인가 | 소유 principal만 · 403/404 · 와일드카드 구독 금지 |
| lab E2E | in-cluster DNS `http://aura-gateway.aura.svc.cluster.local:8080` · **port-forward 금지** · authorize+202 (SSE pump=후속) |
| 매니페스트 | `k8s/gateway/` Deployment **replicas≥2** · Service · **MQT 없음** · **PG 없음** |
| Non-goals (SSE 슬라이스) | live NATS SDK · live LLM Gateway (Fair Queue는 아래 절) · admin-ui Chat |

### Gateway · Fair Queue / Rate Limit (M3 · §2.2)

```bash
bash deploy/scripts/check-gateway-fair-queue.sh   # Token Bucket + max_inflight + noisy fixture (no cluster)
```

| 항목 | M3 고정 |
|------|---------|
| 문서 | [`docs/gateway-fair-queue.md`](docs/gateway-fair-queue.md) |
| 알고리즘 | Token Bucket + `max_inflight` · 키=`tenant_id` |
| 기본 수치 | rate **10**/s · burst **30** · inflight **20** |
| 거부 | **429** (`rate_limited` / `max_inflight_exceeded`) · JetStream 미적재 |
| 상태 | JetStream KV `aura_quota` · `quota.{tenant_id}` — Gateway가 첫 요청 때 생성(사전 작업 없음) |
| 로컬 확인 | `bash deploy/scripts/smoke-gateway-quota-kv.sh` (nats-server 필요 · no cluster) |
| 주의 | 실행 정보·`after_seq` 버퍼·승인 대기가 파드 메모리라 Gateway는 **1대 유지** |
| Non-goals | done 구독 별도 Deployment · F1 샤딩 |

### Gateway · inflight `release` + bypass re-check (M3 · §2.2)

```bash
bash deploy/scripts/check-gateway-inflight-release.sh   # terminal release + ensureAdmitted poison (no cluster)
```

| 항목 | M3 고정 |
|------|---------|
| 문서 | [`docs/gateway-inflight-release.md`](docs/gateway-inflight-release.md) |
| 감산 | stream `run.completed`/`error` · event `aura.events.agent.invoke.done`/`error` |
| 우회 | `agent_invoke` `ensureAdmitted` → 429 poison · 재큐 금지 |

### Object Store · `content_ref` (M2 / V2.1 · 번들 GetObject)

```bash
bash deploy/scripts/check-object-store-content-ref.sh   # doc gate: RustFS + 256KB ref-only + schema
bash deploy/scripts/check-object-store-rustfs.sh         # aura-content 매니페스트 · Function Secret · activate 리더
bash deploy/scripts/check-object-store-orphan-gc.sh  # 90d + object_gc CronJob ([docs/memory-object-gc.md](docs/memory-object-gc.md))
bash deploy/scripts/check-compliance-erase.sh          # compliance.erase static + unit
```

| 항목 | M2 고정 |
|------|---------|
| 문서 | [`docs/object-store-content-ref.md`](docs/object-store-content-ref.md) · [`docs/object-store-rustfs-migration.md`](docs/object-store-rustfs-migration.md) · [`docs/object-store-orphan-gc.md`](docs/object-store-orphan-gc.md) · [`../services/object-store/DESIGN.md`](../services/object-store/DESIGN.md) |
| 제품 | **RustFS** (S3-compatible / SigV4 · Apache-2.0); NCP/AWS는 endpoint 스왑 |
| 버킷 | **`aura-content` 단일** — `refs/` · `archive/` · `bundles/` prefix 공유; Barman=`aura-pg` 분리 |
| 매니페스트 | [`k8s/rustfs/`](k8s/rustfs/) 단일 노드 · Secret `aura-object-store-creds` · ConfigMap `aura-s3` · 랩 `bootstrap.sh` |
| 규칙 | >256KB 또는 PII → `content_ref` only · public ACL 금지 · 저장 암호화=볼륨 |
| 번들 읽기 | agent/mcp 기본 `loadBundle`=Pod LRU→`GetObject` · activate는 캐시 없음 |
| 고아 GC | grace **90일** · `aura.tasks.memory.object_gc` · live 참조 시 스킵 · 미리보기 `AURA_OBJECT_GC_DRY_RUN=1` |
| erase | 계획→승인→24시간 유예(취소) `/v1/erasures` · [`docs/compliance-erase.md`](docs/compliance-erase.md) · DDL 순서 control → memory · 탈퇴/해지=[`docs/offboarding.md`](docs/offboarding.md) |
| Non-goals | CI 라이브 RustFS · SDK 업로드 |

### memory TTL 정책 + 월 파티션 DROP (M1 수치 · M4 job)

```bash
bash deploy/scripts/check-memory-ttl.sh       # 14d/24mo/12mo + DROP CronJob + needs_archive
bash deploy/scripts/check-memory-archive.sh   # Parquet → 검증 → DROP CronJob
```

| 항목 | 고정 |
|------|------|
| 수치 | [`docs/memory-ttl-policy.md`](docs/memory-ttl-policy.md) — short **14일** · epi **24개월** · audit **12개월** · 일 1회 |
| M4 DROP | [`docs/memory-ttl-drop.md`](docs/memory-ttl-drop.md) · CronJob `k8s/memory-ttl/` · `services/memory/src/ttl.rs` · 체크포인트 [`checkpoint_ttl.rs`](../services/memory/src/checkpoint_ttl.rs) · 미리보기 `AURA_TTL_DRY_RUN=1` |
| short_term / audit | 만료 월 파티션 **DROP RESTRICT** |
| episodic | 콜드 → `needs_archive` (archive 후 DROP) |
| 태스크 | `aura.tasks.memory.ttl` (식별용 · consumer 없음 · CronJob 실행) |

### PG Multi-AZ / PITR (M1 초안 · apply 비범위)

```bash
bash deploy/scripts/check-pg-ha.sh                   # draft shape + RPO/RTO doc gate (no cluster)
bash deploy/scripts/check-pg-pitr-drill.sh           # M4 drill runbook + restore draft (no Barman)
bash deploy/scripts/check-pg-pitr-drill-calendar.sh  # M5 recurring drill calendar
SMOKE_PITR_STATIC=1 bash deploy/scripts/smoke-pg-pitr-drill.sh
```

| 항목 | M1 초안 |
|------|---------|
| 토폴로지 | CNPG `instances≥3` + zone anti-affinity — [`docs/pg-ha-pitr-topology.md`](docs/pg-ha-pitr-topology.md) |
| 참고 매니페스트 | `k8s/pg-pooler/cluster-ha.draft.yaml` (**kustomization 미포함**; 값 채운 뒤 별도 apply) |
| **RPO** | **≤ 5분** (연속 WAL archive 전제) |
| **RTO** | **≤ 1시간** (페일오버 또는 PITR 신규 Cluster+DSN 전환) |
| recall | 옵트인 `aura-pg-pooler-ro` (`type: ro`); store는 RW Pooler only |
| 실측 | M4 lab-1 완료 — [`docs/pg-pitr-drill.md`](docs/pg-pitr-drill.md) · restore draft `cluster-pitr-restore.draft.yaml` · 선택 재측정 `run-pg-pitr-lab-drill.sh` · CNPG 라이브=`AURA_PITR_LIVE=1` |
| 훈련 캘린더 | M5 — [`docs/pg-pitr-drill-calendar.md`](docs/pg-pitr-drill-calendar.md) · `check-pg-pitr-drill-calendar.sh` (분기≥1 · 스택변경≤14일) |

## 제거 (개발 클러스터만)

```bash
helm uninstall fission -n fission || true
helm uninstall keda -n keda || true
kubectl delete -k deploy/k8s/base || true
# CRD·PVC는 필요 시 수동 삭제
```

## 참고

- Fission install: https://fission.io/docs/installation/
- Fission × KEDA MQT / NATS JetStream: https://fission.io/docs/usage/triggers/message-queue-trigger-kind-keda/nats-jetstream/
- Internal auth + KEDA gap: https://fission.io/docs/installation/internal-auth/ (`internalAuth.enabled=false` until signing-aware connectors)
