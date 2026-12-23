# Egress 차단 검증

정책 정본: [`mcp-bundle-isolation.md`](mcp-bundle-isolation.md) · 계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §9.1 · 매니페스트: [`deploy/k8s/sandbox-egress/`](../k8s/sandbox-egress/).

| 검증 | 방법 | 클러스터 |
|------|------|----------|
| `check-egress-block-verify.sh` | 정책 YAML을 읽어 대상별 허용·차단을 계산(`services/sandbox-egress/evaluate-egress.js`) | 불필요 |
| `smoke-sandbox-egress.sh` | 임시 네임스페이스에 같은 정책과 Function 모양의 파드를 만들어 실제로 접속 · 컨테이너 권한 확인 · 끝나면 삭제 | 랩 |

라이브 스모크는 **정책 없이도 먼저 접속해 본다**. 원래 닿지 않던 대상이 «차단됨»으로 통과하지 않게 하기 위해서다. `default`의 파드와 정책은 건드리지 않는다.

대상 목록의 정본은 두 스크립트의 `ALLOW`/`DENY`다. LLM Gateway는 허용, 공급자 LLM 주소를 포함한 외부 주소는 직접 접속을 모두 막는다 — [`aura-egress-proxy`](egress-registration.md)로만 나간다.

```bash
bash deploy/scripts/check-egress-block-verify.sh
bash deploy/scripts/smoke-sandbox-egress.sh
```
