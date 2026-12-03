# `secrets_ref` · K8s Secret (랩 1차)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #11 · §9.2.  
Resolve wire: [`svc-control-resolve.md`](svc-control-resolve.md).  
제품 매니페스트: [`../k8s/mcp-secrets/`](../k8s/mcp-secrets/).  
구현: [`../../services/secrets-resolver/`](../../services/secrets-resolver/).

**이 문서 범위:** 랩 1차 SoR=`K8s Secret` · ref 형식 · Fission mount 경로 · mcp-invoke materialize · RBAC resourceNames · etcd 암호화 체크리스트.  
**Non-goals:** OpenBao / Transit live · 테넌트별 API GET SecretResolver · agent_invoke 전용 시크릿 스토어 UI · Git에 실키 커밋.

---

## 경계

| 항목 | 값 |
|------|-----|
| SoR | K8s Secret (`default` ns · Fission Function과 동일) |
| Overlay | `user_meta.secrets_ref` **문자열만** · plaintext 금지 |
| Materialize | `mcp_invoke` `factory(cfg, secrets)` **직전** |
| 배송 | Function `spec.secrets` 파일 마운트 (`/secrets/<ns>/<name>/<key>`) |
| OpenBao | 후속 (Transit/`compliance.erase`와 분리 유지) |

---

## Ref 형식

```text
k8s:secret/<name>
```

- 랩 ns는 암시 **`default`** (예: `k8s:secret/aura-naver-search`).
- 그 외 스킴(`secret://…`, `vault:…`)은 1차에서 materialize하지 않고 **문자열 패스스루**(번들 env 폴백 하위호환).
- `k8s:` 인데 형식이 틀리면 `secrets_ref_unsupported`.
- mount에 키가 없으면 `secrets_unresolved`.

---

## Mount · RBAC

| 경로 | 의미 |
|------|------|
| `/secrets/default/aura-naver-search/client_id` | Fission mount (object-store creds와 동일 레이아웃) |
| `/secrets/default/aura-naver-search/client_secret` | 동일 |

- Function YAML이 `aura-naver-search`를 `spec.secrets`에 나열한 파드만 파일을 본다.
- Role `get` `resourceNames: [aura-naver-search]` + SA `aura-mcp-invoke` — 최소 권한 문서·후속 PodSpec 배선용.

---

## Ops (랩)

1. `kubectl apply -f deploy/k8s/mcp-secrets/` (+ Function 패치 apply).
2. Secret 플레이스홀더를 **실 Naver Client Id/Secret으로 교체** (`REPLACE_ME_*` 금지).
3. Admin Overlay: principal = Chat Settings Principal · `secrets_ref`=`k8s:secret/aura-naver-search`.
4. 클러스터: **etcd encryption at rest** 켜기(운영 체크리스트 · 제품 YAML 비포함) — [`../SETUP.md`](../SETUP.md).

---

## Commands

```bash
bash deploy/scripts/check-secrets-k8s-ref.sh
node services/secrets-resolver/resolve-secrets.selftest.js
node services/mcp-invoke/nodejs/handler.selftest.js
cd services/mcp-invoke/python && ../../.venv/bin/pytest -q test_factory.py
kubectl apply -f deploy/k8s/mcp-secrets/
# edit Secret values, then Overlay secrets_ref=k8s:secret/aura-naver-search
```
