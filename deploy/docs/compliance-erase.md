# 개인정보 파기 `compliance.erase`

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #17 · §9.3.  
코드: [`services/compliance/`](../../services/compliance/)(작업자) · [`services/control/erasures.js`](../../services/control/erasures.js)(계획·승인 API) · DDL [`compliance_erase.sql`](../sql/compliance_erase.sql) · [`job_runs.sql`](../sql/job_runs.sql) · 매니페스트 [`../k8s/compliance-erase/`](../k8s/compliance-erase/).

**이 문서 범위:** 사용자 한 명 또는 테넌트 하나의 **개인정보를 지우고, 남은 것을 세어 보고**하는 기능.  
**Non-goals:** 계정 삭제 · 권한 회수 · 에이전트/MCP의 삭제나 소유권 이전 → [`offboarding.md`](offboarding.md) · 고아 파일 회수 → [`memory-object-gc.md`](memory-object-gc.md) · PG 백업·로그·LLM 제공자 쪽 사본.

---

## 세 기능의 구분

| 기능 | 하는 일 | 상태 |
|------|---------|------|
| `compliance.erase` | 개인정보 파기 + 잔여 보고 | 이 문서 |
| 사용자 탈퇴 | 계정·권한·자산 소유권 정리 → **erase 호출** | 설계만([`offboarding.md`](offboarding.md)) |
| 테넌트 해지 | 테넌트 자산 전체 정리 → **erase 호출** | 설계만(위와 같음) |

---

## 흐름

1. **계획** `POST /v1/erasures` — 지울 것(`erase`)과 남을 것(`remain`)을 센다. 아무것도 지우지 않는다.
2. **승인** `POST /v1/erasures/{id}/approve` — `confirm`에 사용자 ID(테넌트면 테넌트 ID)를 다시 적는다. 계획 후 24시간이 지났으면 거부. **되돌릴 수 없다.**
   개인 시크릿은 K8s에 접근할 수 있는 control-admin이 여기서 지운다(K8s 값 → 행). 실패하면 승인되지 않는다.
3. **1차 파기** — 작업자가 승인된 요청을 집어 실행한다.
4. **2차 파기** — 20분 뒤 같은 일을 반복한다. 승인 순간 처리 중이던 대화 저장과, 이미 발급된 업로드 주소(15분)로 늦게 올라온 파일을 잡는다.
5. **판정** — "오류가 없었다"가 아니라 **남은 것을 다시 세어** 정한다.

| 상태 | 뜻 | 이벤트 `aura.events.compliance.erase.*` |
|------|----|------|
| `completed` | 남은 개인정보 0 | `.done` |
| `partial` | 끝났지만 남은 것이 있음(`report.left`) | `.partial` |
| `failed` | 8회 재시도 후 포기 | `.error` |

`.partial`은 파기 완료가 **아니다**. **계정이 남아 있으면 항상 `partial`이다**(`account_records`) — erase는 계정을 지우지 않기 때문이다. `completed`는 탈퇴·해지가 계정·권한·자산을 먼저 정리한 뒤 호출했을 때 나온다.

**기준 시각 = 승인 시각.** 계정이 살아 있으므로 그 뒤에 만든 데이터는 지우지 않는다. 지운 대화 ID는 `memory_erased_sessions`에 남고, 같은 대화에 다시 쓰면 `session_erased`로 거부된다 — 사용자는 새 대화를 시작해야 한다.

---

## 지우는 것

| 저장소 | 대상 |
|--------|------|
| PG 대화·메모리 | 본인만 참여한 대화의 `memory_chat_sessions/messages` · `memory_items` · `memory_embeddings` · `memory_audit` · `memory_topic_summaries` · `memory_edges` · `agent_checkpoints` · 피드백 + 대화 밖의 본인 행 |
| PG 그래프 노드 | 위 관계가 사라져 아무도 가리키지 않게 된 노드(노드는 테넌트 공용이라 남이 쓰면 보존) |
| PG 기타 | 즐겨찾기 · 첨부 소유 기록 |
| `refs/` 파일 | 첨부 + 지운 행이 쓰던 파일. 테넌트 범위는 `refs/` 전체 |
| NATS | `AURA_EVENTS` · `AURA_TASKS` · `AURA_DLQ`에서 본인 대화·ID가 적힌 메시지 |
| K8s | 개인 시크릿 값 + 그것을 쓰는 입력 항목 |

## 남기고 보고하는 것 (`report.left`)

| 키 | 이유 |
|----|------|
| `account_records` · `group_memberships` | 계정 — 탈퇴의 일 |
| `asset_permissions` · `asset_settings` | 에이전트·MCP의 소유자·공유·개인 설정 — 탈퇴의 일 |
| `audit_records` | 감사 기록의 행위자. 계정이 있는 동안 바꾸지 않는다 |
| `shared_sessions` · `shared_files` | 다른 사용자도 쓰는 대화·파일. 그 대화 안의 본인 메시지·메모리는 지운다 |
| `unowned_items/topics/edges/nodes/audit/embeddings` · `unowned_files` | 누구 것인지 기록이 없음 |
| `unidentified_events` | 본문은 있으나 누구 것인지 적혀 있지 않은 메시지(`agent.invoke.error` 등 · 최대 90일 뒤 만료) |
| `archive_files` | 아카이브 파일 — 읽고 고쳐 쓰는 기능이 아직 없음 |
| `encrypted_refs` | 암호화 키를 파기할 수 없었던 파일 수 |

`unowned_*`와 `unidentified_events`는 **테넌트 전체에서 센 값**이다. "이 사용자의 것일 수 있다"는 뜻이지 확정이 아니다.  
번들 zip **안**에 적힌 개인정보는 검사하지 않는다.

**닿지 않는 곳:** PG 백업/WAL(보존 기간 뒤 만료) · 컨테이너 로그 · LLM 제공자. 결과에 숫자로 나오지 않으므로 고지문에는 별도로 적는다.

---

## 키 파기(crypto-shredding)

§9.3은 암호화 키 파기를 요구하지만 **지금은 파기할 키가 없다.** OpenBao가 설치돼 있지 않고 암호화된 참조(`content_ref.enc`)도 없다. 그래서 평문을 직접 지우며, "키를 파기했다"고 보고하지 않는다. `enc`가 붙은 참조를 지우면 `encrypted_refs`로 세어 `partial`이 된다. 저장 암호화가 들어올 때 키 파기 단계를 1차 파기 **앞에** 넣는다(kid 형식: `tenant:{tenant_id}:user:{user_id}:v{N}` · 마스터 키에서 유도한 키는 금지).

---

## 안전장치

- **권한의 근거는 DB의 승인 행뿐이다.** NATS는 인증이 없으므로 `aura.tasks.compliance.erase` 메시지는 "지금 확인하라"는 신호로만 쓰고 내용은 읽지 않는다. 메시지가 없어도 30초마다 확인한다.
- 승인과 작업 등록은 한 트랜잭션. 같은 대상의 진행 중 요청은 하나뿐(`erasure_already_running`).
- 모든 단계가 반복 가능하다. 작업자가 죽으면 30분 뒤 다른 실행이 이어받고, 실패는 간격을 늘리며 8회까지 재시도한다.
- 파일은 삭제 대상 등록(`memory_object_deletions.reason=<request_id>`)을 행 삭제와 같은 트랜잭션에서 한다 — 행만 지워지고 파일이 잊히는 틈이 없다. GC의 하루 한도에는 들어가지 않는다.
- 결과와 이벤트는 한 트랜잭션으로 저장하고, 발행에 실패하면 다음 확인 때 다시 보낸다([작업 이력](memory-batch-cronjobs.md#작업-이력이벤트-재발행)).
- 요청이 끝나면 사용자 ID를 지우고 `subject_hash = sha256(request_id:사용자 ID)`만 남긴다. 감사 기록·이벤트에는 `request_id`만 적는다.

---

## 탈퇴·해지에서 부르는 법

`createErasure` → `approveErasure`(또는 같은 HTTP API)에 `origin`=`user_offboarding`|`tenant_offboarding`, `origin_ref`=탈퇴/해지 요청 ID를 넣는다. 끝났는지는 `GET /v1/erasures/{id}` 또는 이벤트의 `origin_ref`로 안다. `origin_ref`는 이벤트에 그대로 실리므로 **사용자 ID를 넣지 않는다**.

---

## 배포

`aura-compliance-erase` Deployment(replicas=1 · memory 파드와 분리 · PG·NATS·S3 접속 정보 필요). 순서: control DDL → memory DDL → control-admin·작업자 이미지. 작업자는 `memory_*`·`control_*`에 DELETE하는 유일한 외부 컴포넌트다(ARCHITECTURE §9.3 예외).

## 검증

```bash
bash deploy/scripts/check-compliance-erase.sh        # 정적 + 단위
bash deploy/scripts/smoke-memory-lifecycle.sh        # 랩: 임시 DB · 실제 Pooler
```
