# Memory batch CronJobs — 스케줄

계약 현행: [ARCHITECTURE.md](../../ARCHITECTURE.md) §3.2 · §6.2.2 · [ROADMAP.md](../../ROADMAP.md) M4.  
관련: [`memory-ttl-policy.md`](memory-ttl-policy.md) · [`memory-ttl-drop.md`](memory-ttl-drop.md) · [`object-store-orphan-gc.md`](object-store-orphan-gc.md) · [`memory-archive.md`](memory-archive.md) · [`memory-consolidate-promotion.md`](memory-consolidate-promotion.md).

**이 문서 범위:** TTL / archive / object_gc를 **Kubernetes CronJob이 하루 1회 핸들러를 직접 실행**하는 형태.  
**Non-goals:** NATS JetStream native schedule · 상시 Deployment consumer · Fission MQT · consolidate **유형 승격**(→ capture topic LTM · [`memory-capture-topic-ltm.md`](memory-capture-topic-ltm.md)).

**결정:** 배치 = **CronJob only**. NATS 스케줄러 비채택. **상시 파드 없음** — Job이 `aura/memory-batch` 바이너리를 돌리고 종료한다.

| 이미지 | 역할 |
|--------|------|
| **`aura/memory-capture`** | topic LTM capture (상시 Deployment) |
| **`aura/memory-recall`** | recall sync (상시 Deployment) |
| **`aura/memory-batch`** | ttl · archive · object_gc **one-shot** (consolidate promote **퇴역**) |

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
| ~~`aura-memory-consolidate-cron`~~ | **퇴역** (유형 승격 → capture persist) |
| `aura-memory-partitions-cron` | `psql -f memory_partitions_ensure.sql` (`postgres:16-alpine` · 00:30 UTC · 월 창 −1…+3 생성만 · 만료된 `short_term` 월 제외, DROP=ttl) |

---

## 스케줄·정책

| 항목 | 값 |
|------|-----|
| 주기 | **일 1회** · **UTC** `0 0 * * *` |
| `concurrencyPolicy` | **`Forbid`** |
| 네임스페이스 | **`aura`** |
| 역할 | CronJob = **handler 실행** · Deployment consumer **없음** |
| 비채택 | NATS publish→상시 consumer · NATS KV/JetStream 스케줄 |

멱등: envelope `id`는 일자·테넌트 기반 (`batch_payload`).

---

## 작업 이력·이벤트 재발행 (설계)

**지금:** 작업을 커밋한 뒤 이벤트를 한 번 발행한다. 발행에 실패하면 경고만 남고 이벤트는 사라진다. 기록은 Job 로그뿐이다(Job 3개 보관 · 노드 로그 수명). TTL·GC 이벤트는 구독자가 없어 지금 잃는 것은 알림이지 데이터가 아니다. 삭제한 파일은 `memory_object_deletions`에 남지만, **TTL의 DROP은 로그 말고는 기록이 없다**.

**erase 전에 필요한 것:** 삭제 요청은 "처리했다"를 나중에 증명해야 하므로 이벤트 유실을 허용할 수 없다.

| 항목 | 설계 |
|------|------|
| 표 | `job_runs(run_id PK, job, started_at, finished_at, status, report JSONB, event_subject, event_body, published_at)` — 배치 공통 · 테넌트 행이 아니므로 본문에 테넌트 데이터를 넣지 않는다 |
| 시작 | 작업 **전에** `status='running'` 행을 커밋 — 못 쓰면 작업하지 않는다. `running`으로 남은 행 = 도중에 죽은 실행 |
| 끝 | 결과와 이벤트 본문을 **한 트랜잭션**으로 기록(outbox) |
| 발행 | `published_at IS NULL`을 발행 → ack → `published_at` 갱신. 매 실행 시작 때 밀린 것부터 |
| 중복 | 최소 한 번 전달 — `Nats-Msg-Id=run_id`(스트림 중복 창), 구독자는 `run_id`로 멱등 |
| TTL | DROP과 같은 트랜잭션에서 파티션 이름·행 수를 이력에 추가 — DROP됐는데 기록이 없는 틈을 없앤다 |
| 보존 | 12개월(`memory_audit`와 동일) |

구현은 erase의 **첫 단계**로 한다(ROADMAP M4 erase 행). TTL·GC도 그때 같은 표로 옮긴다.

---

## 매니페스트

| 경로 | 내용 |
|------|------|
| `deploy/k8s/memory-{consolidate,ttl,archive,object-gc}/cronjob.yaml` | one-shot CronJob |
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
