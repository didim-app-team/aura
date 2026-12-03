# secrets-resolver (내부)

계약·형식: [`../../deploy/docs/secrets-k8s-ref.md`](../../deploy/docs/secrets-k8s-ref.md).

**이 문서 범위:** `k8s:secret/<name>` 파서 · Fission mount 디렉터리 → map · injectable 테스트.  
**Non-goals:** OpenBao 클라이언트 · K8s API GET · TTL 캐시 이벤트 배선.

---

## 모듈

| 경로 | 역할 |
|------|------|
| `resolve-secrets.js` | Node 파서·mount resolve |
| `resolve_secrets.py` | Python 패리티 |
| `resolve-secrets.selftest.js` | Node TDD |
| `test_resolve_secrets.py` | Python TDD |

---

## Commands

```bash
node services/secrets-resolver/resolve-secrets.selftest.js
.venv/bin/pytest -q services/secrets-resolver/test_resolve_secrets.py
```
