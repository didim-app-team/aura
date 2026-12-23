# Memory batch CronJobs — 스케줄

계약 현행: [ARCHITECTURE.md](../../ARCHITECTURE.md) §3.2 · §6.2.2 · [ROADMAP.md](../../ROADMAP.md) M4.  
관련: [`memory-ttl-policy.md`](memory-ttl-policy.md) · [`memory-ttl-drop.md`](memory-ttl-drop.md) · [`object-store-orphan-gc.md`](object-store-orphan-gc.md) · [`memory-archive.md`](memory-archive.md) · [`memory-consolidate-promotion.md`](memory-consolidate-promotion.md).

**이 문서 범위:** TTL / archive / object_gc(하루 1회)와 embed(매시)를 **Kubernetes CronJob이 핸들러로 직접 실행**하는 형태.  
**Non-goals:** NATS JetStream native schedule · 상시 Deployment consumer · Fission MQT · consolidate **유형 승격**(→ capture topic LTM · [`memory-capture-topic-ltm.md`](memory-capture-topic-ltm.md)).

**결정:** 배치 = **CronJob only**. NATS 스케줄러 비채택. **상시 파드 없음** — Job이 `aura/memory-batch` 바이너리를 돌리고 종료한다.

| 이미지 | 역할 |
|--------|------|
| **`aura/memory-capture`** | topic LTM capture (상시 Deployment) |
| **`aura/memory-recall`** | recall sync (상시 Deployment) |
| **`aura/memory-batch`** | ttl · archive · object_gc · embed **one-shot** (consolidate promote **퇴역**) |

---

## 모양

```
CronJob (UTC 일 1회)
    │  command: /aura-memory-{ttl|consolidate|archive|object-gc}
    ▼
Job Pod (수명=실행 시간만) → handler stub/실배선 → 종료
```

| CronJob | command |
|---------|---------|
| `aura-memory-ttl-cron` | `/aura-memory-ttl` |
| `aura-memory-archive-cron` | `/aura-memory-archive` |
| `aura-memory-object-gc-cron` | `/aura-memory-object-gc` |
| `aura-memory-embed-cron` | `/aura-memory-embed` ([`memory-embedding.md`](memory-embedding.md)) |
| ~~`aura-memory-consolidate-cron`~~ | **퇴역** (유형 승격 → capture persist) |
| `aura-memory-partitions-cron` | `psql -f memory_partitions_ensure.sql` (`postgres:16-alpine` · 00:30 UTC · 월 창 −1…+3 생성만 · 만료된 `short_term` 월 제외, DROP=ttl) |

---

## 스케줄·정책

| 항목 | 값 |
|------|-----|
| 주기 | **일 1회** · **UTC** `0 0 * * *` · embed만 매시 20분 |
| `concurrencyPolicy` | **`Forbid`** |
| 네임스페이스 | **`aura`** |
| 역할 | CronJob = **handler 실행** · Deployment consumer **없음** |
| 비채택 | NATS publish→상시 consumer · NATS KV/JetStream 스케줄 |

멱등: envelope `id`는 일자·테넌트 기반 (`batch_payload`).

---

## 작업 이력·이벤트 재발행

TTL·object GC·embed·[`compliance.erase`](compliance-erase.md)가 공용으로 쓴다. 표 [`job_runs`](../sql/job_runs.sql) · 코드 `services/memory/src/job_runs.rs`. 테넌트 행이 아니므로 **개인정보를 넣지 않는다**.

| 항목 | 동작 |
|------|------|
| 시작 | 작업 **전에** `running` 행을 커밋한다. 못 쓰면(DB 미설정 포함) 작업하지 않고 실패한다 |
| 끝 | 결과와 이벤트 본문을 **한 문장**으로 기록한다 |
| 발행 | 밀린 이벤트까지 오래된 순으로 발행 → ack → `published_at`. 실패하면 남겨 두고 다음 실행이 보낸다(작업 자체는 성공) |
| 중복 | 최소 한 번 전달 — `Nats-Msg-Id=run_id`, 구독자는 본문의 `run_id`로 구분한다 |
| 죽은 실행 | 1시간 넘은 `running`은 다음 실행이 `failed`(`interrupted`)로 닫고 `.error`를 보낸다 |
| TTL | DROP과 같은 트랜잭션에서 파티션 이름·행 수를 남긴다 — 지웠는데 기록이 없는 틈이 없다 |
| 미리보기 | dry-run은 이력도 이벤트도 남기지 않는다 |
| 보존 | 12개월(발행된 것만 정리) |

---

## 매니페스트

| 경로 | 내용 |
|------|------|
| `deploy/k8s/memory-{ttl,archive,object-gc,embed-job}/cronjob.yaml` | one-shot CronJob |
| 각 `kustomization.yaml` | **cronjob만** (deployment.yaml 없음) |

---

## 검증

```bash
bash deploy/scripts/check-memory-ttl.sh
bash deploy/scripts/check-memory-consolidate.sh
kubectl -n aura get cronjob | grep aura-memory
kubectl -n aura get deploy | grep -E 'ttl|consolidate|archive|object-gc' || echo '(none — expected)'
```

---

## 체크리스트

- [x] 스케줄 정본 = **K8s CronJob** · UTC 일 1회 · handler 직접 실행
- [x] 배치 **상시 Deployment 없음**
- [x] 이미지 `aura/memory-batch` on CronJob only
