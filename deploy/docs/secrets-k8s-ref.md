# `secrets_ref` · K8s Secret (랩 1차)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #11 · §9.2.  
Resolve wire: [`svc-control-resolve.md`](svc-control-resolve.md).  
제품 매니페스트: [`../k8s/mcp-secrets/`](../k8s/mcp-secrets/).  
구현: [`../../services/secrets-resolver/`](../../services/secrets-resolver/).  
후속(설계): 번들 입력 항목 · 프로필 개인 시크릿 · 바인딩 · ns `aura-mcp-secrets` · `k8s:secret/<ns>/<name>[#key]` — [`bundle-inputs-user-secrets.md`](bundle-inputs-user-secrets.md).

**이 문서 범위:** 랩 1차 SoR=`K8s Secret` · ref 형식 · Fission mount · mcp-invoke materialize · RBAC · **etcd encryption at rest** · Admin combobox + write-only upsert.  
**Non-goals:** OpenBao를 **시크릿 값 SoR**로 도입 · control-admin/resolve **앱 계층 암복호화** · resolve NATS에 평문 secrets · Admin Secret **값 재조회** · Git에 실키 커밋.  
(OpenBao는 Aura 전체에서 쓰지 않는다 — 저장 암호화·파기는 ARCHITECTURE §9.3.)

---

## 경계

| 항목 | 값 |
|------|-----|
| SoR | K8s Secret (`default` ns · Fission Function과 동일) · label `aura.secret/managed=true` |
| at-rest | **etcd encryption** (클러스터 체크리스트 · 제품 YAML 비포함) — 앱 계층 encrypt/decrypt **안 함** |
| Overlay | `user_meta_items.secret_ref` · `user_secret_id` **키별 참조만** · PG에 평문 금지 · 단일 `secrets_ref`는 `400 legacy_secrets_ref_removed` ([`bundle-inputs-user-secrets.md`](bundle-inputs-user-secrets.md) §9) |
| resolve | 키별 `secret_refs`만 · 평문 secrets 키 금지 |
| Materialize | `secrets-resolver` · `mcp_invoke` `factory` **직전** (마운트 파일 → map) |
| 배송 | Function `spec.secrets` 파일 마운트 (`/secrets/<ns>/<name>/<key>`) |
| Admin | Bundles Config 표의 공통 Secret 키 선택=`GET /v1/secrets?scope=shared`(이름·키 메타만) · Create/Rotate=`PUT /v1/secrets/{name}` write-only · 값 재표시 없음 |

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
- Role `get` `resourceNames: [aura-naver-search]` + SA `aura-mcp-invoke` — mount 경로용.
- SA `aura-control-admin`(ns `aura`) + Role `secrets` get/list/create/update/patch (ns `default`) — Admin list/upsert.

---

## Admin HTTP

| Method | Path | 응답 |
|--------|------|------|
| `GET` | `/v1/secrets` | `{ items: [{ name, keys, secrets_ref }] }` · **값 없음** · managed label만 |
| `PUT` | `/v1/secrets/{name}` | body `{ data: { key: value }, merge?: true }` · blank value=기존 유지 · 응답 `{ secret: { name, keys, secrets_ref } }` · audit `secret.upsert` |

```text
Admin Secrets · Bundles Config 표
  → control-admin (K8s Secret · RBAC)
  → etcd encryption at rest
source_meta.secret_refs · user_meta_items = 키별 k8s:secret/…#<key>
resolve → secret_refs only
secrets-resolver → mount/map (앱 decrypt 없음)
```

---

## Ops (랩)

1. 클러스터: **etcd encryption at rest** 켜기 — [`../SETUP.md`](../SETUP.md).
2. `kubectl apply -k deploy/k8s/mcp-secrets/` · `kubectl apply -k deploy/k8s/control-admin/` (SA+RBAC). 제품 적용은 `apply-product.sh` · `apply-admin-ui.sh` · `apply-ghcr-pin.sh`가 `rbac-control-admin-secrets.yaml`만 적용한다. `mcp-secrets` kustomize 전체 적용은 placeholder Secret 값을 다시 쓸 수 있어 배포 경로에 넣지 않는다.
3. Admin Bundles Config 표: 시크릿 입력 항목마다 공통 Secret 키를 고르거나 새로 만든다(write-only) → `secret_refs`에 키별로 기입.
4. (대안) `kubectl`로 placeholder `REPLACE_ME_*` 교체 후 동일 ref 선택.

---

## Commands

```bash
bash deploy/scripts/check-secrets-k8s-ref.sh
node services/control/secrets-store.selftest.js
node services/control/admin-http.selftest.js
node services/secrets-resolver/resolve-secrets.selftest.js
kubectl apply -k deploy/k8s/mcp-secrets/
kubectl apply -f deploy/k8s/mcp-secrets/rbac-control-admin-secrets.yaml
kubectl apply -k deploy/k8s/control-admin/
```
