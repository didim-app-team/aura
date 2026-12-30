# compliance (내부 설계)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #17 · **§9.3**. 동작·범위·결과 해석: [`deploy/docs/compliance-erase.md`](../../deploy/docs/compliance-erase.md).  
이미지: **`aura/compliance-erase`** (Rust).

**이 문서 범위:** 승인된 파기 요청을 실행하는 작업자의 내부.  
**Non-goals:** 계획·승인 API(`services/control/erasures.js`) · 계정/자산 정리 · memory 파드에 합치기.

## 모듈

| 경로 | 역할 |
|------|------|
| `src/lib.rs` | `process_next` — 작업 집기(lease) → `begin`(유예·취소 확인) → 파기 기록 → 1·2차 파기 → `verify` → `conclude`. S3·NATS·K8s·파기 기록은 트레이트 |
| `src/erase_log.rs` | 외부 전용 버킷의 파기 기록 쓰기·읽기 · 설정 검사 |
| `src/reerase.rs` | 복구 뒤 재파기 — 기록 정렬 · 기록에 없는 활성 요청 취소 · 대상 대조 · 재등록 · 개방 표시 해제 |
| `src/events.rs` | subject별 소유 필드(`RULES`)와 판정(`Erase`/`Keep`/`Unknown`) |
| `src/secrets.rs` | 개인 시크릿 K8s 삭제 · 이름 재계산(`personalSecretName`과 같은 값) |
| `src/streams.rs` | JetStream 순회·삭제 · 깨우기 대기 · 발행 |
| `src/main.rs` | 상주 루프 · `--once` · `--reerase` |
| `tests/erase_live.rs` | 임시 PG에서 실행(ignored) |

`aura-memory`를 라이브러리로 쓴다: 테넌트 트랜잭션 · 참조 확인(`live_refs`)과 키 잠금 · `job_runs`.

## 규칙

- 무엇을 지울지와 무엇이 남았는지는 SQL 함수 두 개(`compliance_erase_sessions` · `compliance_erase_counts`)가 정한다. 새 개인정보 테이블을 추가하면 **집계 함수부터** 고친다 — 파기 코드를 빠뜨려도 `residual`로 드러난다. 사용자 ID 컬럼이 늘면 `compliance_erase_subject`에도 넣는다. 체크포인트가 만료된 뒤에도 참여자 원장(`agent_checkpoint_participants`)을 같이 읽고, 파기 때 대상 원장 행을 지운다. 이 동일성은 원장이 남아 있는 97일 안에서만 보장한다.
- `principal=None`은 테넌트 전체를 뜻한다. 사용자 범위인데 ID가 비면 실행하지 않는다(`request_subject_invalid`).
- 메시지 본문의 이름 언급은 소유 근거가 아니다. 새 메시지 종류를 추가하면 `RULES`(또는 내용이 없으면 `NO_TEXT`)에 적는다 — 빠뜨리면 `unidentified_events`로 드러난다.
- 쓰기는 모두 `tx()`를 거친다(임대 연장 + `lease_token` 확인). `with_tenant_tx`를 직접 쓰는 곳은 `begin`과 재파기의 취소·재등록뿐이다.
- 시각 비교는 `created_at`이 아니라 SQL `memory_source_time` / Rust `run_time`(같은 규칙)으로 한다.
- 요청·보고·로그에 사용자 ID를 새로 적지 않는다.
- `conclude`가 `not_checked`와 `not_checked_policy`를 함께 붙인다. 성공·재시도 소진·재파기가 모두 이 함수를 거치므로 한쪽에만 붙는 결과가 생기지 않는다. `not_checked_policy()`는 인자가 없는 고정 값이다. `conclude`는 정해진 키만 이벤트 payload로 복사하므로 `report`에 공개 필드를 더하면 그 목록에도 넣는다.
- 정책의 보관 일수는 다른 컴포넌트 상수의 사본이다. `check-compliance-erase.sh`가 `aura_backup.py` `KEEP_DAYS` · `otlp-ingester` `RETENTION_DAYS`와, 단위 테스트가 문서의 JSON 예시와 대조한다.
- 파기 기록 PUT이 412 또는 409(Cloudflare R2 bucket lock)를 받으면 `append`가 기존 객체를 읽어 내용이 같을 때만 성공한다. 다르면 `erase_log_conflict`, 읽기 실패와 그 밖의 상태 코드는 오류다. `aura-s3`는 상태 코드를 바꾸지 않는다. R2는 버킷 전용 토큰과 보관 기간과 같은 bucket lock을 쓴다([`compliance-erase.md`](../../deploy/docs/compliance-erase.md) «파기 기록 버킷»).

## Commands

```bash
cargo test -p aura-compliance-erase
bash deploy/scripts/check-compliance-erase.sh
bash deploy/scripts/smoke-memory-lifecycle.sh          # 랩 · 임시 DB
docker build -f services/compliance/Dockerfile -t aura/compliance-erase:local .
```
