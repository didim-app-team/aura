# DeepEval Job (내부 설계)

계약: [`deploy/docs/agent-observability-phoenix.md`](../../deploy/docs/agent-observability-phoenix.md) §7.  
일정: [ROADMAP.md](../../ROADMAP.md) «Agent 관측».

**이 문서 범위:** ns `aura` Job이 Phoenix 데이터셋을 읽고 Gateway로 에이전트를 호출한 뒤 DeepEval 점수를 실험 annotation으로 남기는 방법.

## 경계

| 항목 | 값 |
|------|-----|
| 실행 | control-admin이 Job 생성 · 이미지 `aura/eval-job` · control-admin이 미리 만든 `experiment_id`를 재사용 |
| 호출 | Gateway `POST /v1/agent/invoke` · principal `aura-eval` · `stream=true` · 예제마다 새 `session_id` · 헤더 `X-Aura-Eval-Job-Token`(projected SA token) |
| 점수 | Phoenix REST `POST /v1/experiments/{id}/runs` · `POST /v1/experiment_evaluations` · 예제마다 `traceparent`를 만들어 invoke에 보내고 그 `trace_id`로 연결(Gateway가 호출자의 트레이스를 이어 씀) |
| 메트릭 | DeepEval 내장 이름 + `GEval` custom. 데이터셋에 필드가 없으면 그 예제·메트릭을 실패로 기록 |
| Judge | LLM Gateway `POST /v1/chat/completions` · 헤더 `x-aura-tenant-id` |
| 이미지 | uid 65532 · DeepEval 캐시 `/tmp/.deepeval` · 외부 사용 통계 전송 끔(`DEEPEVAL_TELEMETRY_OPT_OUT=1`) · 빌드 때 메트릭 import 확인 |
| 금지 | Phoenix로 스팬 직접 송신 · Chat History/capture · HITL `deny` 우회 |

## Commands

```bash
.venv/bin/python -m pytest -q services/eval-job
docker build -f services/eval-job/Dockerfile -t aura/eval-job:local .
bash deploy/scripts/check-eval-job.sh
```
