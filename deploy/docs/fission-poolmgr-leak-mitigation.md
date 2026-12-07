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

## Release gate (root fix)

1. Wait for a **tagged** Fission release that includes `#3596` (expected `v1.27.1` or next minor).
2. Upgrade CRDs + Helm `fission-all` (`install-runtime.sh` `FISSION_VERSION`); router **and** executor together. Keep KEDA on the version that release’s [compat table](https://fission.io/docs/installation/compatibility/) pins (still 2.20.x for 1.27.0).
3. Pass: after specialize burst, specialized pods reclaim within `idletimeout`; no permanent `activeRequests` stick; lab E2E PASS.
4. After fix verification, re-tune concurrency/poolsize from lab measurements if needed.

## Verify

```bash
bash deploy/scripts/check-fission-poolmgr-mitigation.sh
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
