# OTel (Function · NATS · PG) + 시크릿 마스킹 (M4 · §9.2)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #17 · §9.2 (로그/트레이스 마스킹 · OTel attribute 허용 목록).  
내부: [`../../services/otel/DESIGN.md`](../../services/otel/DESIGN.md).  
마스킹: `services/otel/mask.js` (`maskSecrets` · 규칙은 [`nats-mtls-secrets.md`](nats-mtls-secrets.md) M3와 동일 · Rust `aura-otel::mask_secrets` 패리티).

**이 문서 범위:** Function · NATS · PG 스팬에 **`aura.tenant_id` / `aura.session_id` / `aura.run_id`** 필수 · attribute **allowlist** · `maskSecrets` 재사용으로 시크릿 평문 금지.  
**Non-goals:** live full-cluster Collector/OTLP exporter CI 필수 · erase · PITR · M5 대시보드 · auto-instrumentation SDK 본배선 · query parameter / DSN attribute.

---

## 상관 ID (M4 성공 기준)

모든 Aura 앱 스팬(Function · NATS · PG)은 다음 키를 **비어 있지 않게** 가진다.

| key | 의미 |
|-----|------|
| `aura.tenant_id` | 테넌트 |
| `aura.session_id` | 세션 |
| `aura.run_id` | 런(UUIDv7 등) |

누락 시 `assertSafeAttributes` → `missing_context:<key>`.

---

## Attribute allowlist

허용 키만 export. 그 외(`secrets` · `authorization` · `api_key` · `password` · `db.query.parameter.*` · `db.connection_string` · 임의 키)는 **드롭** 또는 `disallowed_attr` 거부.

| 영역 | 허용 예 |
|------|---------|
| 상관 | `aura.tenant_id` · `aura.session_id` · `aura.run_id` |
| Function | `faas.name` · `aura.function.name` · `aura.rpc.subject` |
| NATS | `messaging.system.name`=`nats` · `messaging.operation.name` · `messaging.destination.name` |
| PG | `db.system.name`=`postgresql` · `db.operation.name` · `db.query.summary` · (선택) parameterized `db.query.text` |
| 공통 | `server.address` · `server.port` · `error.type` |
| 관측 확장 (§9.9) | LLM · 엔진 스냅샷 · MCP 요약 · 원문(opt-in) — 목록 정본 [`agent-observability-phoenix.md`](agent-observability-phoenix.md) §3 |

빌더: `buildFunctionSpanAttributes` · `buildNatsSpanAttributes` · `buildPgSpanAttributes` (`services/otel/spans.js`).  
구현 3종(Node `services/otel` · Rust `crates/aura-otel` · Python `services/otel/python`)은 공용 fixture `services/otel/testdata/attr-policy.json`으로 패리티를 검증한다.  
PG는 `query_params` / `connection_string`을 **무시**한다 — DSN·바인드 값 평문 금지.

---

## 시크릿 마스킹

1. `sanitizeAttributes` → `maskSecrets` 후 allowlist 필터. 원문 키는 테넌트 opt-in일 때만 남기고 값 패턴을 가린다(§9.9).  
2. `assertSafeAttributes` → 필수 상관 ID + 비허용 키 거부 + Bearer/`sk-`/DSN 패턴 잔존 거부.  
3. Collector redaction allowlist(운영)는 동일 키 집합을 따르되, **앱 계층 거부가 SoR** — live Collector는 Non-goal.

금지: 시크릿 plaintext를 OTel attribute · 로그 · NATS 감사 프레임에 기록 (ARCHITECTURE §1 · §9.2).

---

## 검증

```bash
bash deploy/scripts/check-otel-function-nats-pg.sh
node services/otel/attributes.selftest.js
node services/otel/spans.selftest.js
```

M4 성공 기준: 트레이스에 tenant/session/run id · 시크릿 평문 없음.
