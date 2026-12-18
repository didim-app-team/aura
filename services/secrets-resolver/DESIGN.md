# secrets-resolver (내부)

계약·형식: [`../../deploy/docs/secrets-k8s-ref.md`](../../deploy/docs/secrets-k8s-ref.md).

**이 문서 범위:** `k8s:secret/<name>` 파서 · Fission mount 디렉터리 → map · **번들 입력 값 선택**(`k8s:secret/<ns>/<name>[#key]` · K8s API GET · TTL ≤ 60s 캐시) · injectable 테스트.  
**Non-goals:** OpenBao 클라이언트 · `secrets.rotated` 이벤트 배선(1차는 TTL만) · K8s `list`/`watch`.  
값 선택 규칙 정본: [`../../deploy/docs/bundle-inputs-user-secrets.md`](../../deploy/docs/bundle-inputs-user-secrets.md) §4.2.

---

## 모듈

| 경로 | 역할 |
|------|------|
| `resolve-secrets.js` | Node 파서·mount resolve |
| `resolve_secrets.py` | Python 패리티 |
| `resolve-secrets.selftest.js` | Node TDD |
| `test_resolve_secrets.py` | Python TDD |
| `select-inputs.js` · `select_inputs.py` | 입력 항목 값 선택(현행 사용자 바인딩 → 관리자 값) · ref 파서 · K8s Secret reader(GET·TTL) |
| [Context 전환](../../deploy/docs/context-overlay.md) | `user_editable`은 쓰기 권한이다. 선택된 관리자 대리 등록값도 적용하고, 잘못된 개인 참조는 공용 인증 정보로 대체하지 않는다. |
| `testdata/select-inputs.cases.json` | Node·Python 공유 케이스 |
| `select-inputs.selftest.js` · `test_select_inputs.py` | TDD |

허용 namespace(ns 명시 ref): env `AURA_INPUT_SECRETS_NAMESPACES`(기본 `aura-mcp-secrets`). ns 없는 ref는 기존 `default` mount 경로.

---

## Commands

```bash
node services/secrets-resolver/resolve-secrets.selftest.js
node services/secrets-resolver/select-inputs.selftest.js
.venv/bin/pytest -q services/secrets-resolver/test_resolve_secrets.py services/secrets-resolver/test_select_inputs.py
```
