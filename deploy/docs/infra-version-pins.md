# Infra version pins (Aura lab)

Bootstrap pins live in [`../SETUP.md`](../SETUP.md) and install scripts. This page is the **upgrade / hold / mitigate** matrix so “latest stable” is not applied blindly.

Related: [`fission-poolmgr-leak-mitigation.md`](fission-poolmgr-leak-mitigation.md).

## Matrix (2026-12-07)

| 구성요소 | Repo 핀 | 최신 안정 (조사일) | 판정 |
|----------|---------|-------------------|------|
| NATS | `nats:2.15.3-alpine` | 2.15.3 | **패치 적용** |
| KEDA | Helm chart **2.20.2** | 2.21.1 | **보류** — Fission 1.27 builds/tests against KEDA **v2.20** ([compat](https://fission.io/docs/installation/compatibility/)) |
| Fission | Helm/CRD **1.27.0** | 1.27.0 only (`v1.27.1`/`v1.28` 없음) | **유지** + Untap leak **완화**; root fix = tagged release with [#3596](https://github.com/fission/fission/pull/3596) |
| Fission Node 런타임 | `node-env:1.35@sha256:d6c7ce0e…` · `node-builder:1.35@sha256:0e087a39…` (Node **22.22.3**) | 1.35 (2026-12-23) | **핀** — `latest`와 같은 이미지. 외부 HTTPS 프록시(`NODE_USE_ENV_PROXY`)에 Node ≥ 22.21 필요 |
| Fission Python 런타임 | `python-fastapi-env:1.35.0` · `python-fastapi-builder:1.35.0` | — | **유지** |
| CNPG | chart **0.29.2** / app **1.30.2** | 동일 | **유지** (이미 최신) |
| PostgreSQL major | **16** (+ pgvector ≥ 0.8) | 17/18 이미지 존재 | **major 보류** |
| RustFS | `rustfs/rustfs:1.0.7@sha256:69bd3c4d…` | 1.0.7 | **패치 적용** |
| cloudflared (lab Tunnel) | `cloudflare/cloudflared:2026.12.0` | 2026.12.0 | **핀** — [`cloudflare-tunnel-admin-ui.md`](cloudflare-tunnel-admin-ui.md) · `--no-autoupdate` |

## Hold reasons

- **KEDA 2.21:** Fission MQT path is validated on 2.20.x; SETUP forbids 2.21 until a newer Fission compat row says otherwise. Revisit only with a Fission bump.
- **PG major:** RLS, LIST/RANGE partitions, HNSW/pgvector, PITR drill cost — separate milestone.
- **Fission `main` images:** not a lab default pin (repro/rollback/KEDA skew).

## Mitigation while Fission stays 1.27.0

| 설정 | 값 |
|------|-----|
| async Function `concurrency` | `2` |
| async Function `requestsPerPod` | `4` |
| async Environment `poolsize` | `1` |
| sync Environment `poolsize` | `2` (RPC concurrency/rpp default 1) |

See [`fission-poolmgr-leak-mitigation.md`](fission-poolmgr-leak-mitigation.md).

## Verify

```bash
bash deploy/scripts/check-image-pins.sh   # 버전 없는 이미지·latest 금지 (CI에서 실행)
bash deploy/scripts/check-fission-poolmgr-mitigation.sh
bash deploy/scripts/check-object-store-rustfs.sh
# after cluster apply:
#   kubectl -n aura get sts nats -o jsonpath='{.spec.template.spec.containers[0].image}{"\n"}'
#   kubectl -n aura get sts rustfs -o jsonpath='{.spec.template.spec.containers[0].image}{"\n"}'
#   bash deploy/scripts/smoke-streams.sh   # when cluster up
#   bash deploy/scripts/smoke-lab-e2e.sh   # optional full gate
```

## Fission root-fix gate

Do **not** bump `FISSION_VERSION` until a release tag contains `#3596`. Then: CRD + `fission-all` together → idle-reap / lab E2E → only then consider KEDA if compat table moves to 2.21.
