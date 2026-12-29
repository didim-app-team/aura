# services/ops — 운영 드릴·측정 헬퍼

**범위:** 플랫폼 운영 검증용 소형 유틸(PG PITR 드릴 측정·캘린더 · DLQ Replay 플래너 · 백업/복구 도구).  
**Non-goals:** 라이브 CNPG apply · Barman 자격증명 · 훈련 캘린더 UI · Advisory DLQ 이관 · 자동 replay 루프.

## PITR drill

| 파일 | 역할 |
|------|------|
| `pitr-drill/measure.js` | RPO/RTO 계산·예산(≤5m/≤1h) 판정 |
| `pitr-drill/measure.selftest.js` | 단위 + committed `drill-1.record.json` PASS |
| `pitr-drill/drill-1.record.json` | lab-1 실측 기록 (커밋) |
| `pitr-drill/calendar.js` | 분기 cadence·스택변경 14일 준수 평가 |
| `pitr-drill/calendar.selftest.js` | 캘린더 단위 |
| `pitr-drill/calendar.json` | 정책 시드 + history (lab-1=2026-Q4) |

절차·클러스터 draft: [`deploy/docs/pg-pitr-drill.md`](../../deploy/docs/pg-pitr-drill.md).  
정기 훈련: [`deploy/docs/pg-pitr-drill-calendar.md`](../../deploy/docs/pg-pitr-drill-calendar.md).

## DLQ Replay

| 파일 | 역할 |
|------|------|
| `dlq-replay/replay.js` | Term envelope parse · dry-run/confirm plan · `aura.dlq.*` 거부 |
| `dlq-replay/replay.selftest.js` | 오프라인 단위 |

런북·CLI: [`deploy/docs/dlq-replay.md`](../../deploy/docs/dlq-replay.md) · `deploy/scripts/dlq-replay.sh`.

## 백업·복구

| 파일 | 역할 |
|------|------|
| `backup/aura_backup.py` | PG·RustFS·K8s Secret → `age` 암호화 파일 하나 · 검증 · 빈 환경 복구 (Python 표준 라이브러리만) |
| `backup/test_aura_backup.py` | 보관 기간·개수 정리 단위 테스트 |
| `backup/Dockerfile` | CronJob용 이미지 `aura-backup` (`pg_dump` 18 · `age` · `kubectl`) |

사용법·형식·한계 정본: [`deploy/docs/backup-restore.md`](../../deploy/docs/backup-restore.md). `PGHOST`가 있으면 그 서버에 직접, 없으면 CNPG primary 파드 안에서 PG 도구를 실행한다.

## Commands

```bash
(cd services/ops/backup && python3 -m pytest -q)
bash deploy/scripts/smoke-backup-restore.sh    # 임시 환경에서 백업 → 복구 → 비교
node services/ops/pitr-drill/measure.selftest.js
bash deploy/scripts/run-pg-pitr-lab-drill.sh   # Docker Postgres WAL PITR → record
bash deploy/scripts/check-pg-pitr-drill.sh
node services/ops/pitr-drill/calendar.selftest.js
bash deploy/scripts/check-pg-pitr-drill-calendar.sh
node services/ops/dlq-replay/replay.selftest.js
bash deploy/scripts/check-dlq-replay.sh
```
