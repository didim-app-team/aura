# HydraDB upstream pins

| 항목 | 값 |
|------|-----|
| Graph engine | [hydra-db/hydradb](https://github.com/hydra-db/hydradb) |
| Image | `ghcr.io/hydra-db/hydradb` — 핀 **`0.5.0`** (`latest` / `sha-*`도 배포됨) |
| MCP (self-host) | 동일 리포 바이너리 **`hydradb-mcp`** (`just mcp-local` / `--local`; 이미지 entrypoint override 가능) |
| Helm | 업스트림 `charts/hydradb` |
| Cloud docs (참고만) | [docs.hydradb.com v2](https://docs.hydradb.com/get-started/v2/introduction) — **이 팩 SoR 아님** |
| License | **ELv2** — 제3자에게 실질 기능을 호스팅/매니지드 서비스로 제공 금지. Aura SaaS 재판매 안 함. |
| Site | [hydradb.com](https://hydradb.com) |

## Aura RustFS 연동 핀

| 항목 | 값 |
|------|-----|
| Endpoint | `http://rustfs.aura.svc.cluster.local:9000` ([`deploy/k8s/rustfs/configmap.yaml`](../../../deploy/k8s/rustfs/configmap.yaml)) |
| Region | `us-east-1` |
| Bucket | **`aura-hydradb`** (`aura-content`와 **분리**) |
| Addressing | path-style |
| Creds (랩) | Secret `rustfs-root` 또는 Hydra 전용 키 — Barman `aura-pg` 금지 |

핀을 올릴 때 이 파일 · [`../install/values.rustfs.yaml`](../install/values.rustfs.yaml) · [`../install/README.md`](../install/README.md)를 **같이** 고친다.
