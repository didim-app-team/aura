# Fission poolmgr Untap leak — mitigation (1.27.0)

**Not a root fix.** Fission v1.27.0 can leave specialized pods with stuck `activeRequests` when router Untap misses the executor cache key (`CacheKeyURG` + ResourceVersion). Idle reaper then never deletes those pods. Upstream fix: [fission#3596](https://github.com/fission/fission/pull/3596) on `main` only; no tagged release yet. Same class reported in [fission#3719](https://github.com/fission/fission/issues/3719).

Pin matrix / upgrade gate: [`infra-version-pins.md`](infra-version-pins.md).

## Mitigation pins (Aura lab)

| 축 | 값 | 대상 |
|----|-----|------|
| async Function `concurrency` | **2** | `aura-agent-invoke` · `aura-mcp-invoke` · `*-py` async |
| async Function `requestsPerPod` | **4** | 동일 async Functions (Pod당 동시 요청; specialize↓) |
| async Environment `poolsize` | **1** | `aura-nodejs-async` · `aura-python-async` |
| sync Environment `poolsize` | **2** | `aura-nodejs-sync` · `aura-python-sync` · RPC concurrency/rpp 기본(1) |

Goal: lower specialize storms / router timeout races that *trigger* Untap misses so orphan **growth rate** drops. Does not clear already-stuck accounting. Theoretical in-flight ≈ `concurrency × requestsPerPod` = **8**/async Function.

## Ops runbook (temporary)

- Executor leader rolling restart resets in-memory `activeRequests` ([#3719](https://github.com/fission/fission/issues/3719)); pods already orphaned stay until deleted. Recurrence expected until `#3596` ships.
- Orphan Pod CronJob GC is **not** this mitigation (safety net only, later).

## Function 갱신

Environment나 Package만 바꾸면 executor는 Function을 새로 준비하지 않는다. **둘 중 하나를 바꾼 뒤에는 Function도 바꿔야 한다.**

| 바꾼 것 | 그대로 두면 |
|---------|-------------|
| Package(새 코드) | 이미 떠 있는 specialized 파드가 옛 코드로 계속 답한다. `idletimeout`(120초) 동안 요청이 없어 파드가 회수된 다음에야 새 코드가 쓰인다 — 요청이 이어지면 바뀌지 않는다 |
| Environment(이미지·env) | 풀 파드가 모두 교체된다. 그 뒤 Function이 응답하지 않거나 `concurrency '2' limit reached`(429 `capacity_exceeded`)가 남을 수 있다 |

멈추는 이유(1.27.0 소스로 추정 · 재현하지 않음): executor는 Function의 UID+resourceVersion+generation별로 파드 수를 센다. 파드를 정리할 때 이미 종료 중인 파드는 건너뛰므로(`spCleanupPodQueueProcessFunc`) 사라진 파드가 계속 자리를 차지할 수 있다. Function이 바뀌면 새로 센다.

| 스크립트 | 하는 일 |
|----------|---------|
| `refresh-functions.sh [function...]` | 풀 준비를 기다림 → `packageref.resourceversion`을 현재 Package 버전으로 patch(이미 같으면 Package에 annotation을 달아 버전을 올린 뒤) → Function마다 빈 요청을 보내 응답 확인 |
| `apply-runtime-envs.sh` | `runtime-envs` 적용 → **실제로 바뀐** Environment의 Function만 위 스크립트로 갱신 |

- `apply-product.sh`는 Function 6개, `apply-ghcr-pin.sh`는 Package를 바꾸는 agent 2개를 갱신한다. Environment만 바꿀 때는 `kubectl apply -k deploy/k8s/runtime-envs` 대신 `apply-runtime-envs.sh`를 쓴다.
- 갱신하면 그 Function의 specialized 파드가 삭제돼 **실행 중이던 작업은 끊긴다.** 작업이 없을 때 실행한다.
- executor는 재시작하지 않는다.

## Release gate (root fix)

1. Wait for a **tagged** Fission release that includes `#3596` (expected `v1.27.1` or next minor).
2. Upgrade CRDs + Helm `fission-all` (`install-runtime.sh` `FISSION_VERSION`); router **and** executor together. Keep KEDA on the version that release’s [compat table](https://fission.io/docs/installation/compatibility/) pins (still 2.20.x for 1.27.0).
3. Pass: after specialize burst, specialized pods reclaim within `idletimeout`; no permanent `activeRequests` stick; lab E2E PASS.
4. After fix verification, re-tune concurrency/poolsize from lab measurements if needed.

## Verify

```bash
bash deploy/scripts/check-fission-poolmgr-mitigation.sh
bash deploy/scripts/check-refresh-functions.sh   # 가짜 kubectl로 갱신 스크립트 실행
# lab (optional growth sample):
kubectl get po -A -l '!managed' 2>/dev/null || true
kubectl get po -A | grep -E 'speciali|poolmgr' || true
```

## Lab baseline note

Record specialized/`managed=false` pod count and age histogram **before/after** apply under similar invoke load. Success for mitigation = slower growth, not zero orphans.

| 시각 (lab) | 지표 | 값 |
|------------|------|-----|
| 2026-12-07 apply 직전 | `kubectl get po -A \| grep -c poolmgr` | **20** (다수 age 45h–6d — Untap orphan 누적) |
| 2026-12-07 apply 직후 | 동일 카운트 | **14** (Environment/Function 재구성으로 일부 교체; 성장률 비교는 이후 동일 부하 구간에서) |
