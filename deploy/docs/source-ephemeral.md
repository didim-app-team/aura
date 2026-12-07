# source_meta.ephemeral (배포 전 테스트)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §6.1.1 · Chat: [`chat-ui.md`](chat-ui.md).

| 항목 | 값 |
|------|-----|
| 컬럼 | `ephemeral BOOLEAN NOT NULL DEFAULT false` |
| mutable | status와 같이 UPDATE 허용 · config 불변과 분리 |
| create | `POST /v1/sources` body `ephemeral: true` |
| list | `GET /v1/sources` 기본 `ephemeral=false` · `?ephemeral=true` 포함 |
| publish | `POST /v1/sources/{id}/publish` → false only |
| GC | `POST /v1/sources/ephemeral/gc` · `created_at+7d` · active+ephemeral → **retired** |
| CronJob | [`../k8s/control-ephemeral-gc/`](../k8s/control-ephemeral-gc/) (lab/product apply) |

```bash
node services/control/admin-http.selftest.js
bash deploy/scripts/check-source-ephemeral.sh
```
