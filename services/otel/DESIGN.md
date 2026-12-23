# otel (내부 설계)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #17 · §9.2 · §9.9.  
일정: [ROADMAP.md](../../ROADMAP.md) M4 — OTel (Function·NATS·PG) · «Agent 관측 (Phoenix + DeepEval)».  
정본: [`deploy/docs/otel-function-nats-pg.md`](../../deploy/docs/otel-function-nats-pg.md) · [`deploy/docs/agent-observability-phoenix.md`](../../deploy/docs/agent-observability-phoenix.md).

**이 문서 범위:** 스팬 attribute **allowlist** · 필수 상관 ID · 원문(content) 키 **테넌트 opt-in** redact·절삭 · Function/NATS/PG 빌더 · 키 기반 `maskSecrets` · Node·Rust·Python 패리티.  
**Non-goals:** OTLP exporter · `traceparent` 전파 · Phoenix 배포(→ 관측 계획 3단계 이후) · SDK auto-instrumentation.

---

## 모듈

| 파일 | 역할 |
|------|------|
| `mask.js` | `MASK` · `maskSecrets` · `maskSecretsForLog` (키 기반) |
| `attributes.js` | `ALLOWED_ATTR_KEYS` · `CONTENT_ATTR_KEYS`/`PREFIXES` · `MAX_CONTENT_CHARS`=8192 · `sanitizeAttributes(attrs, { captureContent })` · `assertSafeAttributes(attrs, { captureContent })` |
| `spans.js` | `buildFunctionSpanAttributes` · `buildNatsSpanAttributes` · `buildPgSpanAttributes` |
| `python/aura_otel.py` | Python 대응 (`sanitize_attributes`/`assert_safe_attributes(…, capture_content=)` · `OtelAttrError`) |
| `testdata/attr-policy.json` | **3언어 공용 fixture** — Node `attr-policy.selftest.js` · Python `test_aura_otel.py` · Rust `crates/aura-otel` |
| `*.selftest.js` | allowlist drop · 상관 ID 필수 · 시크릿/DSN/params 평문 없음 |

규칙:

- 원문 키는 `captureContent=false`면 조용히 버리고, `true`면 시크릿 값 패턴을 `***`로 바꾼 뒤 8192자(코드포인트)로 자른다.
- 엄격 검사 순서: 비허용 키 → 필수 상관 누락 → 원문 외 값의 시크릿 잔존. 에러 메시지는 세 언어 동일(`disallowed_attr:<key>` · `missing_context:<key>` · `plaintext_secret_in_attributes`).
- 정책을 바꿀 때는 fixture를 먼저 고치고 세 구현을 함께 통과시킨다.

호출자는 자체 tracer에 빌더 결과만 `setAttribute`한다. PG `query_params`/`connection_string`은 빌더가 무시.

---

## Commands

```bash
npm test --prefix services/otel
(cd services/otel/python && ../../../.venv/bin/python -m pytest -q)
cargo test -p aura-otel
bash deploy/scripts/check-otel-function-nats-pg.sh
```
