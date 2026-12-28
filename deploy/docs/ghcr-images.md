# GHCR 제품 이미지 게시 · 클러스터 핀 (GHA)

**이 문서 범위:** `main` 푸시 시 제품 이미지를 GHCR에 빌드·푸시 · 플랫폼 **`linux/amd64` + `linux/arm64`** 매니페스트 리스트 · 태그 `latest` + `sha-<short>` · `sha` 계열 **최근 3**개 유지 · 랩/프로드 매니페스트 **GHCR `sha-<short>` 핀** + `imagePullSecrets: ghcr-pull` · factory **tenant_cd** (`.factory/cd.yaml` `driver: host` → 호스트 `apply-ghcr-pin.sh`).  
**Non-goals:** Fission Function archive 게시 · live pull 스모크를 images.yml 필수 조건으로 두지 않음 · GitHub-hosted runner에서 클러스터 kubectl (`deploy.yml` 없음).

게이트: `bash deploy/scripts/check-ghcr-images.sh` · `bash deploy/scripts/check-tenant-cd.sh`  
워크플로: [`.github/workflows/images.yml`](../../.github/workflows/images.yml)  
CD 계약: [`.factory/cd.yaml`](../../.factory/cd.yaml) · `deploy/scripts/apply-ghcr-pin.sh`  
로컬 비상 빌드(DinD): `deploy/scripts/build-*-images.sh` → `aura/*:local` (클러스터 SoR 아님)

---

## 태그

| 태그 | 용도 |
|------|------|
| `latest` | 랩/공유 클러스터 “항상 최신” 플로팅 |
| `sha-<short>` | 불변 핀 · 롤백·감사 (Git `GITHUB_SHA` 7자) |

배포 핀은 `sha-<short>`(또는 digest)를 쓴다. `latest`만으로 프로드 고정 금지.

## Platforms (multi-arch)

| 플랫폼 | 빌드 러너 |
|--------|-----------|
| `linux/amd64` | `ubuntu-latest` (네이티브) |
| `linux/arm64` | `ubuntu-24.04-arm` (네이티브 · QEMU 없음) |

이미지×플랫폼별 digest push 후 `docker buildx imagetools create`로 동일 태그(`latest` · `sha-<short>`)에 매니페스트 리스트를 묶는다. 노드 arch에 맞는 레이어만 pull된다.

---

## 이미지 ↔ 빌드

| GHCR 패키지 | context | Dockerfile | 로컬 비상 태그 |
|-------------|---------|------------|----------------|
| `ghcr.io/<owner>/aura-gateway` | 저장소 루트 | `services/gateway/Dockerfile` | `aura/gateway:local` |
| `ghcr.io/<owner>/aura-llm-gateway` | 저장소 루트 | `services/llm-gateway/Dockerfile` | `aura/llm-gateway:local` |
| `ghcr.io/<owner>/aura-nats-rpc-bridge` | 저장소 루트 | `services/nats-rpc-bridge/Dockerfile` | `aura/nats-rpc-bridge:local` |
| `ghcr.io/<owner>/aura-nats-task-bridge` | 저장소 루트 | `services/nats-task-bridge/Dockerfile` | `aura/nats-task-bridge:local` |
| `ghcr.io/<owner>/aura-control-admin` | 저장소 루트 | `services/control/Dockerfile` | `aura/control-admin:local` |
| `ghcr.io/<owner>/aura-control-resolve` | 저장소 루트 | `services/control/Dockerfile.resolve` | `aura/control-resolve:local` |
| `ghcr.io/<owner>/aura-egress-proxy` | 저장소 루트 | `services/control/Dockerfile.egress-proxy` | `aura/egress-proxy:local` |
| `ghcr.io/<owner>/aura-admin-ui` | 저장소 루트 | `services/admin-ui/Dockerfile` | `aura/admin-ui:local` |
| `ghcr.io/<owner>/aura-memory-capture` | 저장소 루트 | `services/memory/Dockerfile.capture` | `aura/memory-capture:local` |
| `ghcr.io/<owner>/aura-memory-recall` | 저장소 루트 | `services/memory/Dockerfile.recall` | `aura/memory-recall:local` |
| `ghcr.io/<owner>/aura-memory-batch` | 저장소 루트 | `services/memory/Dockerfile.batch` | `aura/memory-batch:local` |
| `ghcr.io/<owner>/aura-compliance-erase` | 저장소 루트 | `services/compliance/Dockerfile` | `aura/compliance-erase:local` |
| `ghcr.io/<owner>/aura-auth` | 저장소 루트 | `services/auth/Dockerfile` | `aura/auth:local` |
| `ghcr.io/<owner>/aura-otlp-ingester` | 저장소 루트 | `services/otlp-ingester/Dockerfile` | `aura/otlp-ingester:local` |
| `ghcr.io/<owner>/aura-eval-job` | 저장소 루트 | `services/eval-job/Dockerfile` | `aura/eval-job:local` |
| `ghcr.io/<owner>/aura-backup` | `services/ops/backup` | `services/ops/backup/Dockerfile` | — (꺼진 CronJob용 · `apply-ghcr-pin.sh` 대상 아님 · [`backup-restore.md`](backup-restore.md)) |

`<owner>` = `github.repository_owner` (랩 핀 기본 `didim-app-team`).

---

## Retention

GHCR 자동 보존 없음 → 워크플로 cleanup:

- 태그된 버전 **최근 3**개 유지 (`keep-n-tagged: 3`) — 최신 버전은 보통 `latest`+`sha-*` 공존
- untagged 삭제

---

## 클러스터 핀 · tenant_cd

1. 매니페스트(`deploy/k8s/**`)는 `ghcr.io/<owner>/aura-*:sha-<short>` + `imagePullSecrets: [ghcr-pull]` + `IfNotPresent`.
2. Secret `ghcr-pull` (ns `aura`) = docker-registry → `ghcr.io`. 없으면 ImagePullBackOff(노드에 해당 태그 캐시가 없을 때).
3. factory TA `tenant_cd`: `.factory/cd.yaml`은 `driver: host` · `script: deploy/scripts/apply-ghcr-pin.sh` · `image_input: image_tag`. `workflow:` 키는 없다(Actions dispatch 아님).
4. 서버에서 호스트 kubectl로 `bash deploy/scripts/apply-ghcr-pin.sh <git-sha|sha-short>` 를 실행한다. 이미지보다 **먼저** control·memory DDL(추가만)과 memory 배치 매니페스트를 적용한다 — 새 이미지가 아직 없는 표에 쓰지 않게. pin은 이미지만 retag하므로 `deploy/k8s/control-admin` kustomize도 이미지 전에 apply한다. 그래야 `AURA_OPENBAO_ADDR`/`TOKEN`이 live Deployment에 붙고, 이어지는 pin·`AURA_EVAL_JOB_IMAGE` set env 뒤에도 남는다. 태그는 GHCR에 있는 `sha-<short>`만. 롤아웃과 `/healthz`는 같은 호스트에서 확인한다. 노드 DNS가 `*.svc.cluster.local`을 못 풀면 Service ClusterIP로 스모크한다.
5. `ghcr-pull`이 이미 있으면 `GHCR_READ_TOKEN`은 필요 없다. 없으면 스크립트가 그 토큰으로 secret을 만들고, 토큰도 없으면 ImagePullBackOff 경고만 낸다.

---

## 운영 메모

1. 패키지 Settings → Actions에 저장소 `GITHUB_TOKEN` write 허용.
2. 첫 푸시 후 Packages에 `aura-*` 12개가 생긴다. **repo public ≠ package public** — GHCR는 기본 `private`. 익명 pull: (a) org Settings → Packages → Package creation → **Public** 허용, (b) 각 패키지 Package settings → Danger Zone → Change visibility → **Public**(원타임; REST visibility API 없음).
3. 클러스터 적용은 GitHub Actions가 하지 않는다. 호스트에 `kubectl`이 있고 ns `aura`에 `ghcr-pull`이 있으면 추가 repo secret 없이 핀한다. private 패키지인데 secret이 없을 때만 `GHCR_READ_TOKEN`. public 패키지면 익명 pull 가능.
4. 랩 핀 태그: 매니페스트·`DEFAULT_GHCR_PIN_TAG`는 게시된 `sha-<short>`만(존재하지 않는 핀 → `manifest unknown`). multi-arch 게시 후 orbstack(arm64)·amd64 노드는 동일 `sha-<short>`/`latest`로 pull된다. 구 amd64-only 태그·레지스트리 장애 시만 `:local` 비상.
5. Function archive(Fission Package)는 이미지가 아니라 저장소의 `archive.zip`이고, 커밋된 `agent-invoke-py/archive.zip`은 운영용 **amd64** 네이티브 wheel이다. `apply-ghcr-pin.sh`는 노드 아키텍처(`kubectl get nodes`)를 보고 amd64가 아니면(예: orbstack arm64) 그 아키텍처로 archive를 **임시 경로에** 새로 빌드해 올린다(저장소 파일 불변). 노드 아키텍처가 섞여 있으면 `AURA_TARGET_PLATFORM=linux/arm64`처럼 지정해야 한다. `apply-product.sh`는 기존대로 저장소 경로에 amd64로 빌드한다.
