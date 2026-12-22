# `aura.tasks.memory.archive` — 콜드 episodic → Parquet (M4)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #8 · §3.2 · **§6.2.2** · **§8**.  
수치: [`memory-ttl-policy.md`](memory-ttl-policy.md) (episodic 핫 **24개월**) · 스케줄: [`memory-batch-cronjobs.md`](memory-batch-cronjobs.md).  
코드: [`archive.rs`](../../services/memory/src/archive.rs) · [`archive_file.rs`](../../services/memory/src/archive_file.rs)(행 ⇄ Parquet) · DDL: [`memory_archive_files.sql`](../sql/memory_archive_files.sql) · 매니페스트: [`../k8s/memory-archive/`](../k8s/memory-archive/).

**이 문서 범위:** 24개월이 지난 `episodic` 월 파티션을 테넌트별 Parquet 파일로 옮기고 파티션을 **DROP**.  
**Non-goals:** 아카이브를 PG로 되돌리는 도구 · 아카이브 검색 · 아카이브 파일의 보존 기한(미정 — 지금은 파기 요청 전까지 보관) · `short_term`/`audit` DROP([`memory-ttl-drop.md`](memory-ttl-drop.md)).

---

## 순서

대상은 TTL이 `needs_archive`로 보고하는 것과 같은 판정이다(카탈로그의 이름·부모·경계가 모두 맞고 `U <= now() - 24개월`).

1. **정리** — 지난 실행이 남긴 미완성 파일(`writing`·`discard`)을 지운다.
2. **예약** — 파일 키를 `memory_archive_files`에 `writing`으로 먼저 커밋한다. 기록 없는 파일이 생기지 않는다.
3. **적재·검증** — 테넌트별로 읽어 올리고, **다시 내려받아** 바이트와 모든 행을 원본과 비교한다. 비교한 객체의 ETag와, 파일에 이름이 나오는 사용자(`memory_archive_subjects`)를 기록한다. 파일 하나는 최대 5만 행 또는 본문 16 MiB 안팎.
4. **참조 등록** — 그 행들이 쓰는 `refs/` 파일을 `memory_content_refs(ref_kind='archive', ref_id=<아카이브 키>)`에 등록한다. 이미 삭제 중인 파일이면 거부된다.
5. **확정** — 한 트랜잭션에서: 파티션 쓰기를 막고(`SHARE` lock) → 테넌트별 행 수와 행 해시 합이 내보낸 것과 같은지, 파일 기록과 참조 수가 모두 남아 있는지 확인 → 파일을 `archived`로 → 해당 행의 임베딩 삭제 → **S3에 모든 파일이 3에서 비교한 ETag 그대로 있는지 다시 확인** → 부모를 잠그고 `DROP TABLE … RESTRICT`.

5가 커밋되기 전까지 정본은 PG다. 어디서 실패해도 행은 그대로이고 다음 실행이 처음부터 다시 한다. lock은 5초까지만 기다리며 확정 단계만 3번까지 재시도한다. S3는 트랜잭션에 들어오지 않으므로 마지막 확인과 커밋 사이의 짧은 틈은 남는다. `DETACH`는 따로 하지 않는다 — DROP과 한 트랜잭션이라 중간 상태가 필요 없다.

**거부하는 경우** (파티션 유지 · `failed` · exit 1): 내보내는 동안 행이 바뀜(`partition_rows_changed_during_archive`) · 모르는 컬럼이 있음(`table_columns_changed`) · RLS로 행이 가려짐(`rows_hidden_by_rls`) · 파일이 원본과 다름(`archive_file_differs_after_write`) · 확정 직전에 파일이 없거나 바뀜(`archive_object_missing` · `archive_object_changed`) · 그때 S3가 응답하지 않음 · 다른 객체가 파티션에 의존.

`memory_items`에 컬럼을 추가하면 `archive_file.rs` `COLUMNS`에도 추가한다. 빠뜨리면 단위 테스트가 실패하고, 배포돼도 작업이 거부한다.

---

## 파일

| 항목 | 값 |
|------|-----|
| 키 | `tenants/{tenant_id}/archive/episodic/{yyyy}/{mm}/{partition}-{uuid}.parquet` — 덮어쓰지 않는다 |
| 형식 | Parquet · Snappy · `content_tsv`(생성 컬럼)를 뺀 `memory_items` 전체 컬럼 |
| 시각 | `TIMESTAMP(MICROS, UTC)` — PG와 같은 정밀도 |
| `metadata` | JSON 원문 |
| 기록 | `memory_archive_files` — 상태 · 행 수 · 객체 sha256 · `memory_archive_subjects` — 파일별 사용자와 행 수(파일 기록과 함께 삭제) |

일반 Parquet 도구로 읽는다(pyarrow 확인):

```python
pyarrow.parquet.read_table("memory_items_episodic_2024_11-….parquet")
```

### 복원 검증

`smoke-memory-archive-restore.sh`는 임시 DB의 한 달을 실제 작업으로 임시 RustFS에 아카이브하고, **파일만으로** 빈 DB에 다시 넣어 모든 행의 모든 컬럼을 원본과 비교한다. 운영용 복원 도구가 아니다. 직접 복원할 때 주의할 점 두 가지:

- `bigint * interval '1 microsecond'`는 먼 시각에서 반올림된다. 초와 마이크로초를 나눠 더한다.
- `jsonb`를 거치면 `-0`이 `0`이 된다.

임베딩은 파일에 없다.

기록에 없는 `archive/` 객체는 **지우지 않는다**. 다른 DB를 보고 있거나 DB를 과거로 복구했을 수 있기 때문이다. 복구로 파티션이 되살아나면 다시 아카이브되고, 이전 파일은 기록에 없는 객체로 남는다.

---

## 다른 기능과의 관계

- **recall** — `episodic`은 행의 나이가 24개월을 넘으면 검색되지 않는다. 아카이브가 실행됐는지와 무관하다.
- **TTL** — 콜드 `episodic`은 보고만 한다. DROP은 이 작업만 한다.
- **객체 GC** — 아카이브된 행이 가리키는 `refs/` 파일은 위 4의 등록 덕분에 보존된다([`content-object-lifecycle.md`](content-object-lifecycle.md)).
- **compliance.erase** — 파일에서 대상자의 행을 빼고 **새 파일로 교체**한다. 남는 행이 없으면 파일을 지운다([`compliance-erase.md`](compliance-erase.md)). 데이터가 아카이브에만 남은 사용자도 `memory_archive_subjects`로 찾아 요청을 접수한다. 아카이브와 동시에 실행돼도 지운 행이 되살아나지 않는다: 확정 단계의 비교가 실패하고, 미완성 파일은 파기 작업이 지운다.
- **그래프** — 노드·엣지는 `item_id`만 갖는 별도 지식이라 그대로 둔다.

---

## 실행 형태

| 필드 | 값 |
|------|-----|
| 실행 | **CronJob** `aura-memory-archive-cron` → `/aura-memory-archive` (`aura/memory-batch`) |
| 주기 | UTC 일 1회 · `Forbid` · 제한 50분 — 한 달치가 한 번에 끝나야 한다(격리 환경 실측: 15만 행 29초) |
| 이벤트 | `aura.events.memory.archived` / `aura.events.memory.archive.error` · 이력 `job_runs` |
| 미리보기 | `AURA_ARCHIVE_DRY_RUN=1` → `would_archive`만 보고 (값 규칙은 TTL과 같다) |

본문: `payload.{archived[{name,rows,tenants,files,embeddings_deleted}],would_archive,kept,skipped,failed}`. 개인정보는 넣지 않는다.

---

## Commands

```bash
bash deploy/scripts/check-memory-archive.sh
cargo test -p aura-memory --lib archive
bash deploy/scripts/smoke-memory-lifecycle.sh   # 랩 · 임시 DB · 실제 Pooler
bash deploy/scripts/smoke-memory-archive-restore.sh   # 랩 · 임시 DB 2개 + 임시 RustFS · 복원 비교
```
