# aura-otlp-ingester — 내부 설계

NATS Core `aura.otel.traces`(queue group `aura-otlp-ingester`)에서 OTLP 스팬 묶음을 받아 `aura-pg`의 스키마 `phoenix`에 넣는다. 왜 Phoenix가 직접 받지 않는지 · 전송 계약(헤더 · 묶음 상한) · 보존 정책은 [`deploy/docs/agent-observability-phoenix.md`](../../deploy/docs/agent-observability-phoenix.md)가 정본이다. 여기에는 데몬 내부만 적는다.

## 흐름

```
NATS sub ──accept()──► mpsc(용량 N 묶음, try_send) ──► run_writer: 채우는 버퍼 ↔ 쓰는 버퍼 ──► PgStore (배치당 1 트랜잭션)
             │  헤더 x-project-name 없음·형식 오류·디코드 실패 → dropped_invalid(메시지 수)
             │  alembic_version 불일치 → dropped_paused
             └ 채널 가득 → dropped_full (구독은 절대 막히지 않는다)
```

| 모듈 | 역할 |
|------|------|
| `decode.rs` | `ExportTraceServiceRequest`(protobuf) → Phoenix 행. Phoenix 23.2.0 `decode_otlp_span` 규칙 그대로: id hex · 시간 µs · 속성 unflatten(trie) · `*.json` 접미 파싱 · 비문자열 `input.value` JSON 인코딩 · span kind 대문자/UNKNOWN · exception 이벤트 속성 필터 · NUL→U+FFFD · 토큰 수는 LLM 스팬만 |
| `buffer.rs` | 상한 있는 채널 + 더블 버퍼. 메모리 상한 = 채널 용량 + 버퍼 2개. 채우는 버퍼가 `flush_spans`에 닿으면 읽기를 멈춰 채널이 차고 그 뒤는 버린다. 쓰기는 `write_retries`번 재시도 후 버린다 |
| `store.rs` | 런타임 `sqlx::query` + `PgPool`(Pooler). 아래 «적재 규칙» · 리비전 확인 · 보존 삭제 |
| `ingest.rs` | NATS 메시지 1건 → 검사 → `offer` |
| `config.rs` | env → 설정(순수 함수) |
| `main.rs` | 연결 · 구독 · 주기 작업(스키마 확인 60초 · 보존 삭제 1시간 · 통계 로그 60초) · SIGTERM 시 구독 해제 → 남은 버퍼 쓰고 종료 |

## 적재 규칙 (Phoenix `insert_span`과 같은 결과)

한 flush의 묶음을 `plan()`이 정리한다: 같은 `span_id`는 처음 것만, trace는 첫 스팬의 project에 속하고 시간 범위는 min/max, 문장마다 키 순으로 정렬(여러 인스턴스 간 교착 방지). 이후 한 트랜잭션에서:

1. **projects** — 없는 이름만 추가(`ON CONFLICT (name) WHERE deleted_at IS NULL`). 삭제 표시된 project의 기존 trace에 온 스팬은 버린다.
2. **traces** — `UNNEST` upsert. 이미 있는 trace는 project를 바꾸지 않고 시간 범위만 넓힌다. `last_span_ingested_at = now()`.
3. **project_sessions** — 세션이 없는 trace에 `session.id`(trim)가 있으면 세션을 만들거나 찾아 붙인다(`COALESCE` — 붙은 세션은 바꾸지 않음). 세션 시간 범위는 붙은 trace들을 덮도록 넓힌다.
4. **spans** — 초기 누적값 = 자기 값(ERROR면 오류 1 · LLM 토큰) + 이미 저장된 직계 자식들의 누적값 합. `ON CONFLICT (span_id) DO NOTHING RETURNING id`.
5. **조상 전파** — 이번에 새로 들어간 스팬마다 초기 누적값을 모든 조상에 더한다(재귀 CTE 1문장 · 깊이 64 상한으로 부모 순환 입력 차단).

결과: 도착 순서·묶음 경계와 무관하게 각 스팬의 누적값 = 저장된 서브트리의 자기 값 합. 실제 Phoenix가 `/v1/traces`로 받은 행과 같음을 라이브 테스트가 확인한다(`live_rows_match_phoenix_own_ingestion`).

계산하지 않는 것: `span_costs`(비용) — 계약상 범위 밖.

## 스키마 버전 고정

`PHOENIX_VERSION = 23.2.0` · `EXPECTED_REVISION = 0ac7174be711`(`store.rs`). `phoenix.alembic_version`이 다르거나 없으면 쓰기를 멈추고(`dropped_paused`) 60초마다 다시 본다. Phoenix 버전을 올릴 때는 ① 새 버전의 모델·마이그레이션에서 위 테이블·`insert_span` 변경을 확인해 `store.rs`·`decode.rs`를 맞추고 ② 상수 두 개 ③ `deploy/k8s/phoenix`의 이미지 태그·Job 이름을 함께 바꾼 뒤 ④ `run-live-tests.sh`(실제 Phoenix와 행 비교)를 통과시킨다.

## 보존 삭제

`delete_older_than(now − 5일)`: `traces`를 1,000행씩 반복 삭제(spans 등은 FK CASCADE) → trace가 남지 않은 오래된 `project_sessions` 삭제. 스키마가 맞을 때만 돈다.

## 설정 (env)

| 이름 | 기본 |
|------|------|
| `NATS_URL` · `NATS_TLS_*_FILE` | `nats://127.0.0.1:4222` · 없으면 평문 |
| `AURA_OTLP_SUBJECT` / `AURA_OTLP_QUEUE` | `aura.otel.traces` / `aura-otlp-ingester` |
| `AURA_OTLP_SCHEMA` | `phoenix` (`[a-z_][a-z0-9_]*`) |
| `AURA_OTLP_CHANNEL_CAPACITY` | 256 (묶음 수 · 묶음당 최대 64 스팬) |
| `AURA_OTLP_FLUSH_SPANS` / `AURA_OTLP_FLUSH_MS` | 1000 / 1000 |
| `AURA_OTLP_WRITE_RETRIES` | 2 |
| `AURA_OTLP_PG_POOL` | 4 |
| `AURA_OTLP_SCHEMA_CHECK_SECS` / `AURA_OTLP_RETENTION_SECS` / `AURA_OTLP_STATS_SECS` | 60 / 3600 / 60 |
| `AURA_DATABASE_{HOST,PORT,NAME,USER,PASSWORD}` | 다른 서비스와 같은 계약 · 호스트는 `aura-pg-pooler`만 · 비밀번호 필수 |

## Commands

```bash
cargo test -p aura-otlp-ingester                       # 단위 테스트 (라이브 테스트는 env 없으면 건너뜀)
cargo clippy -p aura-otlp-ingester --all-targets -- -D warnings
deploy/dev/otlp-ingester/run-live-tests.sh             # Docker: PG16 + PgBouncer(transaction) + Phoenix 23.2.0 — 실제 Phoenix와 행 비교 · NATS 경유 E2E
docker build -f services/otlp-ingester/Dockerfile -t aura/otlp-ingester:local .
kubectl apply -k deploy/k8s/otlp-ingester              # apply-product.sh · apply-ghcr-pin.sh가 호출
```
