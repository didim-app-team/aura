# 개인정보 파기 `compliance.erase`

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #17 · §9.3.  
코드: [`services/compliance/`](../../services/compliance/)(작업자) · [`services/control/erasures.js`](../../services/control/erasures.js)(계획·승인·취소 API) · DDL [`compliance_erase.sql`](../sql/compliance_erase.sql) · [`job_runs.sql`](../sql/job_runs.sql) · 매니페스트 [`../k8s/compliance-erase/`](../k8s/compliance-erase/).

**이 문서 범위:** 사용자 한 명 또는 테넌트 하나의 **개인정보를 지우고, 남은 것을 세어 보고**하는 기능.  
**Non-goals:** 계정 삭제 · 권한 회수 · 에이전트/MCP의 삭제나 소유권 이전 → [`offboarding.md`](offboarding.md) · 고아 파일 회수 → [`memory-object-gc.md`](memory-object-gc.md) · [확인하지 않는 범위](#확인하지-않는-범위-not_checked).

---

## 세 기능의 구분

| 기능 | 하는 일 | 상태 |
|------|---------|------|
| `compliance.erase` | 개인정보 파기 + 잔여 보고 | 이 문서 |
| 사용자 탈퇴 | 계정·권한·자산 소유권 정리 → **erase 호출** | 설계만([`offboarding.md`](offboarding.md)) |
| 테넌트 해지 | 테넌트 자산 전체 정리 → **erase 호출** | 설계만(위와 같음) |

---

## 흐름

1. **계획** `POST /v1/erasures` — 지울 것(`erase`) · 남길 것(`retained`) · 확인할 수 없는 것(`unverifiable`)을 센다. 아무것도 지우지 않는다. 테넌트에 그런 사용자의 흔적이 없으면 `404 principal_not_found`. 데이터가 아카이브에만 남은 사용자도 접수한다(`erase.archived_items` = 그 사용자 이름이 적힌 아카이브 행 수. 이름 없는 행은 세지 않는다).
2. **승인** `POST /v1/erasures/{id}/approve` — `confirm`에 사용자 ID(테넌트면 테넌트 ID)를 다시 적는다. 승인·작업 등록·감사 기록이 **한 트랜잭션**이며 여기서는 아무것도 지우지 않는다(개인 시크릿 포함).
3. **유예 24시간** — `execute_after = 승인 시각 + 24시간`. 그 전에는 작업을 억지로 깨워도 삭제하지 않는다. `POST /v1/erasures/{id}/cancel`로 취소할 수 있고, 작업이 시작되면 `409 erasure_not_cancellable`.
4. **1차 파기** — 작업자가 유예가 끝난 요청을 집어 실행한다.
5. **2차 파기** — 20분 뒤 반복한다. 처리 중이던 대화 저장과, 이미 발급된 업로드 주소(15분)로 늦게 올라온 파일을 잡는다.
6. **판정** — 남은 것을 **다시 세어** 정한다.

**24시간이 두 개다.** 서로 무관하다.

| 규칙 | 시작 | 위치 |
|------|------|------|
| 계획 유효기간 | 계획 시각. 지나면 `409 plan_expired` | `erasures.js` `PLAN_MAX_AGE` |
| 삭제 유예 | 승인 시각. 지나야 삭제 시작 | `erasures.js` `ERASE_GRACE` · DB 제약 `chk_compliance_requests_grace`(더 짧은 값은 저장 불가) |

**동시 실행:** 테넌트 전체 요청과 그 테넌트의 사용자 요청은 함께 진행될 수 없고, 같은 사용자의 요청도 하나뿐이다. DB 트리거가 잠금을 잡고 막는다(`409 erasure_already_running`).

---

## 결과 읽는 법

"작업을 끝냈다"와 "남은 개인정보가 없다"는 다른 값이다.

| 필드 | 값 | 뜻 |
|------|----|----|
| `status` | `planned` `approved` `running` `finished` `failed` `cancelled` | 작업 진행. `failed`=8회 재시도 후 포기 |
| `verification` | `clean` | 남은 것 0 |
| | `retained` | 지울 것은 모두 지움. **정책상 남긴** 계정·권한만 있음 |
| | `residual` | 지우지 못했거나 확인할 수 없는 개인정보가 있음 |

| `report` | 내용 |
|----------|------|
| `execution` | 성공/실패 · 지운 개수(작업자가 도중에 죽었으면 그 실행분이 빠진 값) |
| `verification.not_erased` | 지웠어야 하는데 남은 것 |
| `verification.unverifiable` | 누구 것인지 알 수 없는 것 |
| `verification.retained` | 정책상 남긴 것(탈퇴·해지의 일) |
| `not_checked` | 이 기능이 **보지 않는** 범위(아래) — `clean`이어도 항상 붙는다 |
| `not_checked_policy` | `not_checked`의 키마다 보존 기간이나 처리 방식(아래). 모든 요청에 같은 고정 정책이며, 이 필드가 생기기 전에 끝난 결과에는 없다 |

이벤트: `clean`만 `aura.events.compliance.erase.done`, `retained`·`residual`은 `.partial`, 실패는 `.error`. 계정이 남아 있으면 `clean`이 될 수 없다. `clean`은 탈퇴·해지가 계정·권한·자산을 먼저 정리한 뒤 호출했을 때 나온다.

---

## 승인 이후 데이터의 보호

기준 시각은 **승인 시각**이고, 저장된 시각이 아니라 **사용자가 요청한 시각**과 비교한다. 실행 ID(UUIDv7 · Gateway 발급)에 요청 시각이 들어 있어, 늦게 저장된 옛 작업과 새 작업을 구분할 수 있다(`memory_source_time`). ID가 없으면 저장 시각을 쓴다.

- 삭제는 **행 단위**다. 같은 대화에서 승인 뒤 생긴 메시지·메모리·그래프·체크포인트는 남는다. 대화 목록의 옛 제목·요약은 남은 주제의 것으로 바꾼다.
- 유예 기간의 새 대화는 옛 주제에 합치지 않고 **새 주제**로 요약한다(`memory_same_erase_side`) — 한 요약에 섞이면 지울 수도 남길 수도 없다. 그래도 섞인 주제는 남기고 `mixed_topics`로 보고한다.
- 지운 대화에 **기준 시각 전** 데이터를 다시 쓰면 `session_erased`로 거부된다. 이후 데이터는 쓸 수 있어, 사용자는 같은 대화를 계속할 수 있다.

## NATS 메시지의 소유 판정

메시지 종류(subject)마다 정해진 필드만 읽는다(`services/compliance/src/events.rs` `RULES`). **본문에 등장하는 ID는 근거가 아니다.** DLQ는 원래 subject의 규칙으로 한 번 풀어 판정한다.

| 판정 | 조건 | 처리 |
|------|------|------|
| 삭제 | 테넌트가 같고, 적힌 사용자와 DB의 대화 참여자가 서로 맞고, 요청 시각이 기준 이전 | 덮어써 삭제 |
| 보존 | 다른 테넌트·다른 사용자 또는 기준 이후 요청 | 그대로 |
| 불명 | 사용자·대화가 안 적힘 · 공유 대화인데 사용자가 안 적힘 · 적힌 사용자와 대화가 안 맞음 · 모르는 종류 | **지우지 않고** `unidentified_events`로 보고 |

요청 시각이 없는 메시지는 승인 1시간 뒤부터 새 메시지로 본다.

대화 참여자는 `memory_chat_*` · `memory_items` · `agent_checkpoints` · 참여자 원장에서 읽는다. 원장이 지워진 97일 뒤에는 원장에만 있던 다른 참여자가 빠져 공유 대화가 단독으로 보일 수 있다. 원장까지 없고 다른 흔적도 없으면 계획 요청은 `404 principal_not_found`다. 둘 다 수용한 한계다.

`agent.invoke.done|error` · `mcp.invoke.done|error`의 소유자는 task-bridge가 원본 task에서 적는다([`nats-task-bridge.md`](nats-task-bridge.md)). 그 전에 저장된 실패 이벤트와 Python 응답은 만료(90일)될 때까지 불명으로 남는다. done에는 사용자가 없어 공유 대화의 답변은 불명이다.

---

## 지우는 것

| 저장소 | 대상 |
|--------|------|
| PG 대화·메모리 | (모두 기준 시각 전 행) 본인만 참여한 대화의 `memory_chat_sessions/messages` · `memory_items` · `memory_embeddings` · `memory_audit` · `memory_topic_summaries` · `memory_edges` · `agent_checkpoints` · `agent_checkpoint_participants` · 피드백 + 대화 밖의 본인 행 |
| PG 그래프 노드 | 위 관계가 사라져 아무도 가리키지 않게 된 노드(노드는 테넌트 공용이라 남이 쓰면 보존) |
| PG 기타 | 즐겨찾기 · 첨부 소유 기록 |
| `refs/` 파일 | 첨부 + 지운 행이 쓰던 파일. 테넌트 범위는 `refs/` 전체 |
| `archive/` 파일 | 24개월이 지난 `memory_items`. 본인 행(본인만 참여한 대화의 이름 없는 행 포함)을 뺀 **새 파일로 교체**하고, 남는 행이 없으면 삭제. 사용자 범위는 테넌트의 아카이브 파일을 모두 읽는다([`memory-archive.md`](memory-archive.md)) |
| NATS | `AURA_EVENTS` · `AURA_TASKS` · `AURA_DLQ`에서 위 규칙으로 본인 것이 확인된 메시지 |
| K8s | 개인 시크릿 값(ns `aura-mcp-secrets`) → 그것을 쓰는 입력 항목 → 행. 공유 시크릿은 건드리지 않는다 |

## 남기고 보고하는 것

| 구분 | 키 | 이유 |
|------|----|------|
| `retained` | `account_records` · `group_memberships` | 계정 — 탈퇴의 일 |
| | `asset_permissions` · `asset_settings` | 에이전트·MCP의 소유자·공유·개인 설정 — 탈퇴의 일 |
| | `audit_records` | 감사 기록의 행위자. 계정이 있는 동안 바꾸지 않는다 |
| `not_erased` | `shared_sessions` · `shared_files` | 다른 사용자도 쓰는 대화·파일. 그 대화 안의 본인 메시지·메모리는 지운다 |
| | `archive_files` | 기록에 없는 `archive/` 객체(내용을 알 수 없음) |
| | 그 밖의 표 이름 | 지우지 못한 행(예: 이름이 규칙과 다른 `personal_secrets`) |
| `unverifiable` | `unowned_*` | 누구 것인지 기록이 없음(`unowned_archived_items` = 아카이브 안의 행) |
| | `unidentified_events` | 위 「불명」 메시지(최대 90일 뒤 만료) |
| | `mixed_topics` | 승인 전후가 섞인 요약 |

`unverifiable`은 **테넌트 전체에서 센 값**이다(NATS는 테넌트가 안 적힌 메시지도 포함). "이 사용자의 것일 수 있다"는 뜻이지 확정이 아니다.

## 확인하지 않는 범위 (`not_checked`)

전체 개인정보 파기가 끝났다고 고지하려면 아래를 따로 확인해야 한다. 처리 방침은 2026-12-30에 정했다. 파기는 이 사본들을 지우거나 검사하지 않고, 네 키는 잔여 검증(`verification`)에 넣지 않는다.

| 키 | 남는 것 | 처리 방침 |
|----|---------|-----------|
| `backups` | 백업 파일 · PG 백업/WAL. **복구하면 지운 데이터가 돌아온다** | 기본 **30일** 보관한 뒤 만료된다. 복구하면 사용자에게 열기 전에 다시 파기한다([백업 복구 뒤 재파기](#백업-복구-뒤-재파기)) |
| `logs` | 컨테이너 로그 · OTel 트레이스 · Phoenix 데이터셋·실험·평가 결과 | 컨테이너 로그는 **클러스터의 기본 회전**을 따른다. kubelet/k3s 기본값인 컨테이너당 파일 10Mi, 최대 5개를 운영 전제로 두며 제품이 보존 기간을 강제하지 않는다. OTel 트레이스는 **5일** 뒤 만료된다. 파기 때 둘 다 따로 지우지 않는다. 프롬프트·응답 원문은 **테넌트 opt-in일 때만** 기록한다. Phoenix는 ops 전용이고 데이터셋·실험·평가 결과는 **파기 대상이 아니다**([`agent-observability-phoenix.md`](agent-observability-phoenix.md) §1 · §4 · §5.4) |
| `external_providers` | LLM 제공자 · 외부 MCP가 보관하는 사본 | 운영자가 **수동으로 삭제를 요청**한다(아래 절차). 제공자별 자동 삭제나 삭제 API는 두지 않는다 |
| `bundle_contents` | 번들 zip 안에 적힌 개인정보 | **소유자 책임**이다. 제품은 등록·파기 때 개인정보를 검사하지 않고 결과로 고지만 한다. 기존 [번들 정적 분석](bundle-static-scan.md)은 그대로다 |

### 결과에 적는 처리 방식 (`not_checked_policy`)

`not_checked`가 붙는 모든 결과(`clean` · `retained` · `residual` · 재시도 소진 `failed` · 복구 뒤 재파기)에 아래 값이 그대로 붙고, 같은 값이 `.done` · `.partial` · `.error` 이벤트의 payload에도 실린다. 승인되지 않아 거부된 작업의 `.error` 이벤트에는 두 필드가 모두 없다. `handling`은 고정 코드이고 `summary`는 설명 문장이다.

```json
{
  "backups": {
    "handling": "expire_and_reerase_after_restore",
    "default_retention_days": 30,
    "summary": "Backups expire after the retention period (30 days by default; the deployment may differ). After a restore, erasures are run again before the service opens."
  },
  "logs": {
    "handling": "rotate_and_expire",
    "container_logs_default_max_file_size": "10Mi",
    "container_logs_default_max_files": 5,
    "otel_traces_retention_days": 5,
    "phoenix_datasets_experiments_evaluations": "out_of_scope",
    "summary": "Erasure does not delete logs or traces. Container logs follow the cluster's rotation (assumed kubelet/k3s default: 10Mi per file, up to 5 files per container). OTel traces expire after 5 days. Phoenix datasets, experiments and evaluation results are out of scope of erasure."
  },
  "external_providers": {
    "handling": "manual_operator_request",
    "summary": "The operator manually requests deletion from LLM providers and external MCP services."
  },
  "bundle_contents": {
    "handling": "owner_responsibility_notice",
    "summary": "Personal data inside bundles is the owner's responsibility. The product does not inspect it and only gives this notice."
  }
}
```

이름에 `default`가 있는 값은 **기본 정책**이다. 작업자는 환경의 실제 설정을 읽지 않는다.

- 백업 보관 기간을 `--keep-days`나 `BACKUP_KEEP_DAYS`로 바꾼 환경에서는 실제 기간이 결과의 30일과 다르다. 백업을 멈췄거나 따로 받아 둔 파일, PITR 복구의 한계는 [`backup-restore.md`](backup-restore.md)와 아래 «수용한 한계»를 본다.
- 클러스터의 로그 회전 설정을 바꾼 환경에서는 실제 값이 10Mi × 5개와 다르다. 크기 기준 회전이라 로그가 남는 기간은 정해져 있지 않다.

### 외부 제공자 삭제 요청 절차

운영자가 직접 처리한다.

1. **식별 정보 확보** — 파기가 끝나면 요청의 `principal_id`가 지워지고 `subject_hash`만 남는다. 제공자에게 대상을 알릴 식별 정보는 운영자가 **원래 파기 요청**(접수 기록 등)에서 확보한다.
2. **대상 제공자 확인** — 대상의 데이터가 전달됐을 수 있는 LLM 제공자와 외부 MCP를 찾는다. LLM Gateway 설정([`llm-gateway.md`](llm-gateway.md)), 테넌트에 등록된 MCP, 등록된 외부 주소([`egress-registration.md`](egress-registration.md))를 참고한다. 대화 기록은 파기로 사라지므로 승인 전에 확인해 두는 편이 낫다.
3. **공식 경로로 요청** — 각 제공자가 안내하는 공식 삭제 요청 경로로 요청한다. 방법과 처리 기간은 제공자의 안내를 따른다.
4. **요청 사실 기록** — 파기 `request_id`, 제공자, 요청한 날짜와 경로, 제공자의 접수 번호와 회신을 운영 기록에 남긴다. 이 기록은 Aura가 보관하지 않는다.

---

## 키 파기를 쓰지 않는 이유

2026-12-28에 OpenBao Transit과 사용자별 키 파기(crypto-shredding)를 폐기했다(§9.3).

- 운영 저장소는 모두 개별 삭제가 된다. 키 파기는 고칠 수 없는 로그나 장기 보관 저장소에서 효과가 크다.
- 제대로 하려면 대화·메모리·체크포인트·아카이브·NATS까지 암호화해야 하는데, 메모리 검색의 `tsvector`와 임베딩은 평문이어야 한다.
- 승인 이후 데이터는 남기므로 승인할 때마다 키를 바꿔야 하고, 키 저장소도 데이터 백업과 따로 운영해야 한다.

저장 암호화는 인프라 계층이 맡는다([`../SETUP.md`](../SETUP.md) «전제»).

## 백업 복구 뒤 재파기

| 항목 | 규칙 |
|------|------|
| 파기 기록 | 1차 파기를 시작하기 **전에** 남긴다. 쓰지 못하면 파기를 시작하지 않고 재시도한다 |
| 저장 위치 | 클러스터 밖 S3의 **전용 버킷**(백업 버킷과 별개 · 제품 RustFS 금지). 요청마다 객체 하나를 추가만 하고, 작업자 계정에는 삭제 권한을 주지 않는다. Cloudflare R2에서는 버킷 전용 토큰을 쓰고 삭제·덮어쓰기를 bucket lock으로 막는다 |
| 내용 | `request_id` · `tenant_id` · `scope` · `subject_hash` · `approved_at`(기준 시각) · `execute_after` |
| 대상 식별자 | 기존 `subject_hash`. 복구된 DB에서 `compliance_erase_counts`가 사용자 ID로 보는 모든 컬럼의 값을 같은 방식으로 해시해 맞춘다. 일치하는 값이 없으면 그 백업에 대상 데이터가 없으므로 건너뛴다. 사용자 ID 원문은 기록에 두지 않는다 |
| 보관 기간 | 백업 **30일** · 파기 기록 **90일**. 백업 보관 기간을 늘리면 파기 기록도 그보다 길게 늘린다 |
| 실행 | 복구 뒤 사용자에게 열기 **전에** 백업 시점에 끝나지 않았거나 그 뒤에 시작된 파기를 다시 실행한다. 복구된 DB에서 이미 `finished`인 요청은 건너뛴다 |
| 유예 | 원래 `request_id` · `approved_at` · `execute_after`로 다시 등록한다. 기록은 유예가 끝난 뒤에 남으므로 `chk_compliance_requests_grace`를 바꾸지 않고 바로 실행된다 |
| 순서 | 같은 테넌트의 요청은 `approved_at` 순으로 하나씩 처리한다(`compliance_requests_exclusive`) |
| 기록에 없는 활성 요청 | 파기 기록을 모두 읽은 뒤, 재파기를 시작하기 전에 복구된 DB의 **모든 테넌트**에서 기록에 없는 `approved` · `running` 요청과 그 `compliance.erase` job run을 취소한다. 백업 뒤에 취소된 요청이 되살아나 실행되지 않게 한다. 필요한 파기는 운영자가 서비스를 연 뒤 다시 요청·승인한다 |
| 실패 | 파기 기록을 읽지 못하거나 재파기가 끝나지 않으면 서비스를 열지 않는다 |

전용 버킷은 백업 저장 장소와 함께 준비한다. 랩은 2026-12-29에 Cloudflare R2로 준비했다. 새 환경에서도 버킷과 Secret을 먼저 준비한 뒤 이 기능을 배포한다. 복구 절차는 [`backup-restore.md`](backup-restore.md) «개인정보».

### 파기 기록 버킷

- 객체 이름은 `erase-log/<tenant_id>/<request_id>.json`이다. 작업자는 요청을 `running`으로 바꾼 직후, 무엇이든 지우기 전에 `If-None-Match: *`로 쓴다. 2차 파기와 재파기 때도 다시 쓴다. 이미 있으면 저장소가 412 또는 409(R2 bucket lock)로 답하고, 작업자는 기존 객체를 읽어 내용이 같을 때만 계속한다. 내용이 다르면(`erase_log_conflict`) 시작하지 않고, 기존 객체를 읽을 수 없어도 마찬가지다.
- 쓰지 못하면 요청을 `running`으로 둔 채 2분 뒤 다시 시도한다. 이 재시도는 8회 한도에 들지 않는다.
- 작업자 계정 권한은 `s3:PutObject` · `s3:GetObject` · `s3:ListBucket`이다. `s3:DeleteObject`는 주지 않는다. 버킷 정책으로 `If-None-Match` 없는 PUT을 거부하면 덮어쓰기도 막힌다. 아래 R2 구성은 이 방식 대신 쓴다.
- **Cloudflare R2** — 엔드포인트는 `https://<account-id>.r2.cloudflarestorage.com`, region은 `us-east-1`이다. 이 버킷 하나에만 묶인 Object Read & Write 토큰을 주고 백업 버킷 토큰과 나눈다.
  - R2에는 버킷 정책이 없고 이 토큰은 삭제도 할 수 있다. 그래서 보관 기간과 같은 **90일 bucket lock**(`erase-log/` 또는 버킷 전체)을 걸어 삭제와 덮어쓰기를 막는다. lock이 lifecycle보다 짧으면 그 사이에 기록을 지울 수 있다.
  - lock이 걸린 기존 객체에 다시 쓰면 R2는 412 대신 409를 돌려준다. 작업자는 둘을 같이 처리한다.
  - `erase-log/` 아래에 시험용 객체를 쓰지 않는다. 형식이 틀린 객체 하나가 재파기 전체를 막고, lock 기간에는 지울 수 없다.
- 90일 만료는 버킷 lifecycle 규칙으로 둔다. 기간을 바꾸면 `AURA_ERASE_LOG_RETENTION_DAYS`와 R2 bucket lock도 같은 값으로 맞춘다.
- 설정은 Secret `aura/aura-erase-log`에 둔다([`erase-log.example.yaml`](../k8s/compliance-erase/erase-log.example.yaml)). 설정이 없거나 제품 RustFS · 클러스터 내부 주소 · `aura-content` · 백업 버킷(`AURA_BACKUP_S3_BUCKET`)을 가리키면 작업자는 요청을 집지 않고 30초마다 오류를 남긴다.

### 재파기 실행

- `aura-compliance-erase --reerase`가 기록을 모두 읽고 테넌트별로 `approved_at` 순서대로 하나씩 다시 등록해 `finished`까지 실행한다. 서비스가 닫혀 있으므로 2차 파기는 기다리지 않고 바로 한다.
- 사용자 ID는 `compliance_erase_subject`가 찾는다. 복구된 같은 요청 행에 남은 `principal_id`도 해시가 맞으면 쓴다. 테넌트 범위는 기록의 `tenant_id`로 실행한다.
- 원래 행이 복구된 DB에 있으면 그 행을 다시 쓰고, 파기 도중 기억해 둔 공유 파일·대화 목록은 이어받는다. 새 행의 `requested_by`는 `backup-restore`다.
- 기록에 없는 활성 요청은 `cancelErasure`와 같이 `cancelled`로 바꾸고 `principal_id`를 지우며 `cancelled_by = 'backup-restore'`와 `control_audit`의 `erasure.cancel`을 남긴다. 테넌트는 `job_runs`의 `compliance.erase` 행 · `tenant_meta` · 파기 기록에서 모은다.
- 취소한 `request_id`는 재파기 결과와 `compliance.reerase` 행의 `report.cancelled`에 남는다. 재파기가 실패해 다시 실행해도 이 목록은 이어진다.
- 기록에 없는 `running` 요청에 이미 파기한 흔적(`pass > 0` 또는 `report.execution.deleted`)이 있으면 기록이 빠진 것이므로 아무것도 취소하지 않고 `reerase_unlogged_erasure:<request_id>`로 멈춘다.
- 뒤에 처리할 기록의 요청이 복구된 DB에서 먼저 활성이라 충돌하면 잠시 `failed`로 두었다가 차례에 다시 등록한다. 그 밖의 충돌은 `reerase_conflict`로 멈춘다.
- 백업이 파기 기록 보관 기간보다 오래됐으면 거부한다.
- 복구한 파일의 수정 시각은 복구 시각이므로 백업 시각과 비교한다.

### 수용한 한계 (2026-12-28)

- 테넌트 파기 승인 뒤에 만든 백업에서는 기록 없는 `refs/` 파일이 승인 전 것인지 알 수 없어 남는다.
- PITR 복구는 재파기 대기 표시를 만들지 않는다. PITR을 실제로 도입할 때 재파기를 연결한다([`pg-ha-pitr-topology.md`](pg-ha-pitr-topology.md)).

---

## 안전장치

- **권한의 근거는 DB의 승인 행뿐이다.** 복구 뒤 재파기만 파기 기록으로 원래 승인 행을 다시 만든다. NATS는 인증이 없으므로 `aura.tasks.compliance.erase` 메시지는 "지금 확인하라"는 신호로만 쓰고 내용은 읽지 않는다. 메시지가 없어도 30초마다 확인한다.
- **시크릿은 삭제 권한만 갖는다.** 작업자 ServiceAccount는 ns `aura-mcp-secrets`에서 `delete`만 할 수 있어 값을 읽지 못한다. 공유 시크릿도 같은 ns에 있으므로, 개인 시크릿 이름을 다시 계산해 정확히 같을 때만 지운다. K8s 삭제가 실패하면 행을 남기고 재시도한다.
- **한 작업자만 쓴다.** 임대는 10분이고 모든 트랜잭션이 연장한다. 집을 때마다 `lease_token`이 바뀌어, 임대를 잃은 작업자의 쓰기는 거부된다. 죽은 작업자의 일은 10분 안에 다른 실행이 이어받는다. 실패는 간격을 늘리며 8회까지 재시도한다.
- 모든 단계가 반복 가능하다. 저장소 하나가 멈춰도 나머지는 지우고 전체를 다시 시도한다.
- 파일은 삭제 대상 등록(`memory_object_deletions.reason=<request_id>`)을 행 삭제와 같은 트랜잭션에서 한다. GC의 하루 한도에는 들어가지 않는다.
- 결과와 이벤트는 한 트랜잭션으로 저장하고, 발행에 실패하면 다시 보낸다([작업 이력](memory-batch-cronjobs.md#작업-이력이벤트-재발행)).
- 요청이 끝나거나 취소되면 사용자 ID를 지우고 `subject_hash = sha256(request_id:사용자 ID)`만 남긴다. 감사 기록·이벤트에는 `request_id`만 적는다.

**행 없는 값을 만들지 않는다:** 작업자는 목록 권한이 없어 행이 없는 값을 찾지 못한다. 그래서 control-admin은 개인 시크릿을 만들 때 행을 먼저, 지울 때 K8s 값을 먼저 처리한다. 도중에 멈추면 값 없는 행만 남고, 사용자가 다시 채우거나 지울 수 있다.

### 개인 시크릿이 사라진 뒤의 에이전트

| 상황 | 결과 |
|------|------|
| 필수 입력이고 공통값 없음 | 그 사용자만 `422 inputs_required` — 다시 입력하면 동작 |
| 공통값 있음 | 그 사용자도 **공통값으로** 계속 동작 |
| 다른 사용자 | 영향 없음 |
| 삭제 직전에 이미 시작된 실행 | mcp-invoke 캐시로 **최대 60초** 더 동작 |

## 부하

스트림은 500개씩 읽고(동시 16) 사이마다 20ms 쉰다. 만료·소비된 빈 구간은 건너뛴다. 읽은 위치를 페이지마다 저장하므로 1·2차와 재시도를 통틀어 **각 메시지를 한 번만** 읽는다.

격리 환경 실측(2026-12-22 · 단일 NATS · 파일 저장 · 약 2KB × 10만 개): 초당 약 1.6만 개. 읽는 동안 다른 발행의 지연은 p50 0.4ms로 같고 p99가 0.7 → 2.5ms. 1천만 개면 10분쯤으로 추정한다. 도중에 작업자를 죽이면 저장된 위치에서 이어갔다.

---

## 탈퇴·해지에서 부르는 법

`createErasure` → `approveErasure`(또는 같은 HTTP API)에 `origin`=`user_offboarding`|`tenant_offboarding`, `origin_ref`=탈퇴/해지 요청 ID를 넣는다. 끝났는지는 `GET /v1/erasures/{id}` 또는 이벤트의 `origin_ref`로 안다. `origin_ref`는 이벤트에 그대로 실리므로 **사용자 ID를 넣지 않는다**. 승인 뒤 24시간 유예가 있으므로 탈퇴·해지는 그만큼 기다린다.

---

## 배포

`aura-compliance-erase` Deployment(replicas=1 · memory 파드와 분리 · PG·NATS·S3 접속 정보 + 파기 기록 버킷 Secret `aura-erase-log` + ServiceAccount). 순서: control DDL → memory DDL → RBAC([`rbac-compliance-erase.yaml`](../k8s/mcp-input-secrets/rbac-compliance-erase.yaml)) → control-admin·memory-capture·작업자 이미지. memory-capture는 새 SQL 함수를 부르므로 **DDL보다 먼저 올리면 안 된다**. 작업자는 `memory_*`·`control_*`에 DELETE하는 유일한 외부 컴포넌트다(ARCHITECTURE §9.3 예외).

## 검증

```bash
bash deploy/scripts/check-compliance-erase.sh        # 정적 + 단위
bash deploy/scripts/smoke-memory-lifecycle.sh        # 랩: 임시 DB · 실제 Pooler
```
