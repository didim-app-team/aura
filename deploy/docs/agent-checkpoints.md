# `agent_checkpoints` 예외 테이블 DDL (M3 · Zero Direct Write)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #10 · §2.1 · §6.1 · §7 · §8.  
일정: [ROADMAP.md](../../ROADMAP.md) M3 DDL · **M3.5 writer/resume**.  
DDL: [`../sql/agent_checkpoints.sql`](../sql/agent_checkpoints.sql).  
내부: [`../../services/agent-invoke/DESIGN.md`](../../services/agent-invoke/DESIGN.md) · [`../../services/agent-invoke/checkpoints.js`](../../services/agent-invoke/checkpoints.js).

**이 문서 범위:** `agent_checkpoints` **테이블·인덱스·RLS** · 쓰기 소유 · `state`/`content_ref` · **Pooler writer/resume**.  
**Non-goals:** JetStream replay 소스 · `memory_*` 접근 · 테넌트별 보존 기간 · 대화별 마지막 A2A 행의 연장 보존.

---

## Zero Direct Write 예외

| 항목 | 규칙 |
|------|------|
| 기본 | Function·Gateway·`svc-memory` 등은 PG **직접 쓰기 금지** (§1 #10) |
| 예외 테이블 | **`agent_checkpoints`만** — **`agent_invoke`만** INSERT (append-only 스냅샷) |
| 연결 | **Pooler(transaction)** + `BEGIN` 안 `set_config('app.tenant_id', $1, true)` — 세션 GUC만 허용. Function DSN은 ns `default` Secret `aura-agent-pg` (`AURA_DATABASE_URL`) · 전용 로그인 `aura_agent`(아래 «DB 계정») |
| RLS | `ENABLE` + **`FORCE ROW LEVEL SECURITY`** · `tenant_id::text = current_setting('app.tenant_id', true)` |
| MQT | 본 테이블에 대한 MQT/Fission 핸들러 **없음** (DDL·게이트만) |

다른 서비스·관리 경로가 `agent_checkpoints`에 쓰면 계약 위반이다.

---

## DB 계정

agent-invoke는 테넌트 코드와 같은 프로세스에서 돈다. 그래서 테이블 소유자 `aura`(플랫폼 서비스용)가 아니라 **전용 역할 `aura_agent`** 로 접속한다. `aura`의 접속 정보를 `default` 네임스페이스에 두지 않는다.

| 할 수 있는 것 | 범위 |
|---------------|------|
| INSERT | `agent_checkpoints`에서 코드가 채우는 열만. `id`·`created_at`·`state_schema_version`은 DB 기본값 |
| SELECT | `agent_checkpoints`에서 코드가 읽는 열만 · RLS 적용 |
| 그 밖 | 없음 — 수정·삭제 · 다른 테이블 · 객체 만들기(임시 테이블 포함) · 역할 변경 · RLS 변경 |

- 정본은 [`../sql/agent_db_role.sql`](../sql/agent_db_role.sql)이다. 권한을 다시 맞춘 뒤 역할이 의도보다 많은 일을 할 수 있으면 **실패하고 되돌린다**. PostgreSQL이 모든 로그인에 기본으로 여는 권한(함수 실행 · 임시 테이블)도 닫는다.
- 나중에 만드는 테이블·파티션·함수에는 권한이 생기지 않는다. `checkpoints.js`·`checkpoints.py`가 새 열을 쓰면 이 파일도 고친다(`check-agent-checkpoints.sh`가 비교).
- 체크포인트 INSERT 때 도는 두 검사(`content_ref` · 파기된 대화)는 소유자 권한으로 실행한다. `aura_agent`는 그 검사가 보는 테이블을 읽을 수 없다.

### 만드는 순서

[`ensure-agent-checkpoint-dsn.sh`](../scripts/ensure-agent-checkpoint-dsn.sh)가 모두 한다. `apply-product.sh`와 `apply-ghcr-pin.sh`가 DDL 다음에 부른다. 새 설치와 기존 설치의 순서가 같고, 다시 실행해도 된다.

1. 비밀번호 Secret `aura/aura-pg-agent`를 없을 때만 만든다.
2. CNPG `Cluster`의 `spec.managed.roles`에 `aura_agent`를 더한다. 다른 역할은 그대로 둔다. DB와 Pooler는 재시작하지 않는다.
3. Pooler로 로그인될 때까지 기다린다. PgBouncer는 비밀번호를 DB에서 직접 확인하므로 따로 설정하지 않는다.
4. `agent_db_role.sql`을 적용하고 새 계정으로 읽어 본다.
5. **마지막에** `default/aura-agent-pg`를 바꾼다. 앞에서 실패하면 이전 접속 정보가 그대로 남는다.

Secret 내용이 바뀌면 Fission이 agent-invoke 파드를 새로 만든다. 저장된 체크포인트는 그대로지만 **그때 실행 중이던 대화는 끊길 수 있으므로** 처음 바꿀 때는 사용이 적은 시간에 한다. 내용이 같으면 파드는 바뀌지 않는다.

비밀번호 교체: Secret `aura/aura-pg-agent`를 지우고 스크립트를 다시 실행한다. DB의 비밀번호가 바뀐 뒤 `aura-agent-pg`가 바뀌기까지 몇 초 동안 체크포인트 저장이 실패할 수 있다.

### 적용한 뒤 확인

1. `kubectl -n aura get cluster aura-pg -o jsonpath='{.status.managedRolesStatus}'` — `aura_agent`가 `reconciled`에 있고 `cannotReconcile`은 비어 있어야 한다.
2. Node와 Python Function을 갱신하고 **각각 응답하는지** 본다. `apply-product.sh`·`apply-ghcr-pin.sh`는 마지막에 이 일을 하므로, `ensure-agent-checkpoint-dsn.sh`만 따로 실행했을 때 한다. 실행 중이던 대화는 끊긴다([Function 갱신](fission-poolmgr-leak-mitigation.md)).

   ```bash
   bash deploy/scripts/refresh-functions.sh aura-agent-invoke aura-agent-invoke-py
   ```

3. 대화를 한 번 하고 `agent_checkpoints`에 새 행이 생겼는지 본다.

### 역할을 만들지 못했을 때

스크립트가 실패해도 `default/aura-agent-pg`는 이전 값이라 서비스는 계속된다. 남은 역할 선언과 `aura/aura-pg-agent`는 그대로 두어도 되고, 원인을 고친 뒤 다시 실행하면 이어서 진행한다. 적용을 포기할 때만 아래 순서로 지운다. **`default/aura-agent-pg`가 이미 `aura_agent`를 쓰고 있으면 먼저 아래 «되돌리기»를 한다.**

1. 권한을 거둔다. 권한이 남아 있으면 역할을 지울 수 없다. 역할이 아직 없다는 오류가 나면 넘어간다.

   ```bash
   kubectl -n aura exec "$(kubectl -n aura get cluster aura-pg -o jsonpath='{.status.currentPrimary}')" -c postgres -- psql -d aura -c 'REVOKE ALL ON agent_checkpoints FROM aura_agent'
   ```

2. `kubectl -n aura edit cluster aura-pg`에서 `spec.managed.roles`의 `aura_agent`를 `ensure: absent`로 바꾼다. 역할이 지워지면 그 항목만 뺀다(다른 역할은 남긴다). 항목만 빼면 DB의 역할은 남는다.
3. `kubectl -n aura delete secret aura-pg-agent`

되돌리기: 이전 버전의 `ensure-agent-checkpoint-dsn.sh`를 실행하면 접속 정보만 이전으로 돌아간다. DDL은 두 계정 모두에서 동작하므로 되돌리지 않는다.

---

## DDL 요약 (`agent_checkpoints.sql`)

| 컬럼 | 타입 | 규칙 |
|------|------|------|
| `id` | UUID PK | `gen_random_uuid()` |
| `tenant_id` | UUID NOT NULL | RLS 키 |
| `run_id` | TEXT NOT NULL | Gateway UUIDv7 문자열 (§7) |
| `session_id` | TEXT NOT NULL | 대화 스코프 |
| `principal_id` | TEXT NOT NULL | invoke 주체 |
| `seq` | BIGINT NOT NULL | `(tenant_id, run_id)` 내 단조 증가 |
| `parent_id` | UUID NULL | 동일 run 내 이전 체크포인트(선택 lineage) |
| `kind` | TEXT | `'turn'` \| `'tool'` \| `'final'` |
| `state_schema_version` | INTEGER | 기본 `1` |
| `state` | JSONB | **작은** 재개 스냅샷 — **plaintext 시크릿·API 키 금지** (`secrets_ref` 패턴만) |
| `content_ref` | TEXT NULL | **256KB** 초과·PII·대형 transcript → Object Store (§8); PG `state`에 덤프 금지. 키는 자기 테넌트의 `tenants/{tenant_id}/…`여야 하고 삭제된 객체면 INSERT가 거부된다([`content-object-lifecycle.md`](content-object-lifecycle.md)) |
| `created_at` | TIMESTAMPTZ | append-only 타임스탬프 |

UNIQUE `(tenant_id, run_id, seq)`. 인덱스: `(tenant_id, run_id, seq DESC)`, `(tenant_id, session_id, created_at DESC)`, `(tenant_id, created_at)`.

---

## 보존 (2026-12-30)

- 모든 `kind`의 행은 `created_at`부터 **14일**. 전 테넌트 공통. 답변 원문과 `state`는 이때 지운다.
- 만료 삭제는 기존 `aura-memory-ttl-cron`만 한다. `aura_agent`에는 삭제 권한을 주지 않는다. FORCE RLS와 기존 테넌트 정책 문구는 그대로 둔다(object GC가 그 문구를 비교한다).
- 같은 트랜잭션에서, 그 사용자가 그 대화의 `memory_chat_sessions`나 `memory_chat_messages`에 없을 때만 참여자 원장 `agent_checkpoint_participants`에 `(tenant_id, session_id, principal_id, first_seen_at, last_seen_at)`를 upsert한다. 원장은 FORCE RLS. `aura_agent`는 읽지 못한다.
- 원장은 `last_seen_at`부터 **97일**. 다른 DB 행이 남아 있어도 연장하지 않는다. 같은 TTL 작업이 지운다.
- 테넌트 목록은 RLS 없는 `agent_checkpoint_tenants`다. `tenant_meta`에 없는 테넌트도 빠지지 않는다.
- 참조 파일은 행이 지워진 뒤 기존 object GC(객체 기준 90일 유예)를 따른다. TTL은 객체를 지우지 않는다.
- 대기 원장이 생기면 대기 중 체크포인트는 `expires_at`까지 남기고 만료 정리가 건너뛴다. 구현과 대기 상한(7일 또는 30일)은 대기 원장 기능에서 정한다. 지금의 1단계 `interrupt` 행은 14일에 지운다.
- 첫 실행에서 이미 14일이 넘은 행이 한꺼번에 지워질 수 있다. 1,000행 배치와 CronJob `activeDeadlineSeconds: 600`을 쓰고, 시간이 모자라면 다음 실행이 이어간다.
- 한계: 원장 97일 뒤 다른 참여자가 원장에만 있던 공유 대화는 단독으로 보일 수 있다. 원장까지 없고 다른 흔적도 없으면 파기 요청은 `404 principal_not_found`다.

`state`는 재개에 필요한 최소 메타만 둔다. 토큰 전문·번들·`user_meta` 시크릿 값·로그인 자격 증명은 **`content_ref`** 또는 외부 시크릿 스토어만 허용한다.

---

## 읽기 (후속)

resume/load SELECT도 동일 Pooler + `set_config(..., true)` · FORCE RLS 전제. 본 슬라이스는 DDL·정적 게이트만 고정한다.

---

## 검증

```bash
bash deploy/scripts/check-agent-checkpoints.sh   # DDL + doc + cross-links (no cluster)
bash deploy/scripts/smoke-agent-db-role.sh       # 실제 PostgreSQL·PgBouncer로 계정 권한과 저장·이어하기 (no cluster)
```

스모크에 필요한 프로그램은 PATH에 둔다: PostgreSQL 18 + pgvector(conda-forge `postgresql=18 pgvector`) · `pgbouncer`(배포판 패키지) · Node(`npm ci`) · `requirements.txt`를 설치한 Python(`PYTHON=…`). CNPG가 역할을 만드는 부분은 흉내 낸 것이라 클러스터에서 따로 확인한다.

Related: [`agent-invoke-mqt.md`](agent-invoke-mqt.md) · [`object-store-content-ref.md`](object-store-content-ref.md).