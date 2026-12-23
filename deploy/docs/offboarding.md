# 사용자 탈퇴 · 테넌트 해지 (설계 · 미구현)

일정: [ROADMAP.md](../../ROADMAP.md) 「탈퇴·해지」. 개인정보 파기: [`compliance-erase.md`](compliance-erase.md).

**이 문서 범위:** 계정·권한·자산을 정리하고 `compliance.erase`를 부르는 두 절차의 설계.  
**Non-goals:** 대화·메모리·파일·이벤트 삭제 — 전부 erase가 한다. 여기서 다시 만들지 않는다.

---

## 공통 원칙

- 절차마다 자기 요청 행을 갖는다(`planned → approved → running → completed|partial|failed`). 실행 이력·재발행은 `job_runs`를 그대로 쓴다.
- 계획 화면에서 **무엇이 삭제되고 무엇이 누구에게 넘어가는지** 보여 준 뒤 승인받는다.
- 마지막 단계는 항상 erase다. erase의 `verification`이 `clean`이 아니면 탈퇴·해지도 `partial`이다. erase는 승인 뒤 24시간을 기다리므로 절차 전체도 그만큼 길다.
- erase는 사용자 ID 문자열만 있으면 되므로 계정 행을 먼저 지워도 동작한다. 순서가 반대면 `account_records`가 남아 완료가 되지 않는다.

---

## 사용자 탈퇴

| 순서 | 단계 | 대상 |
|------|------|------|
| 1 | 접속 차단 | `local_auth_credentials.status='disabled'` · `control_principals` 비활성 · 발급된 principal 토큰은 TTL 만료까지 유효하므로 그만큼 기다린다 |
| 2 | 진행 중 작업 확인 | 실행 중인 agent run이 끝나거나 취소될 때까지 대기 |
| 3 | 자산 소유권 처리 | 아래 표 |
| 4 | 권한 회수 | `control_group_members` · `control_source_acl`의 본인 grant · `user_meta`의 본인 설정 |
| 5 | 감사 기록 비식별화 | `control_audit.actor`/`resource_id`의 사용자 ID → 가명. 행은 지우지 않는다 |
| 6 | 계정 삭제 | `local_auth_credentials` · `control_principals` |
| 7 | **erase 호출** | `scope=user` · `origin=user_offboarding` |

### 에이전트·MCP 소유권

| 자산 | 제안 | 이유 |
|------|------|------|
| 비공개 · 아무도 안 씀 | retire | 쓸 사람이 없다 |
| 비공개 · 다른 자산이 참조 | 이전 대상 지정 필수 | retire하면 참조하는 에이전트가 깨진다(`409 source_in_use`) |
| 그룹·테넌트 공유 | 이전 대상 지정 필수(기본 후보=그룹 관리자/테넌트 관리자) | 다른 사용자가 쓰고 있다 |
| 플랫폼 공유(`global`) | 플랫폼 운영자에게 이전 | 다른 테넌트가 쓰고 있다 |

이전 대상을 정하지 않은 자산이 하나라도 있으면 **승인할 수 없다**. 자산에 묶인 개인 시크릿은 이전하지 않는다 — erase가 지우므로 새 소유자가 다시 입력해야 하고, 계획 화면에 그 목록을 보여 준다.

---

## 테넌트 해지

| 순서 | 단계 | 대상 |
|------|------|------|
| 1 | 테넌트 정지 | 로그인·실행·업로드 거부(`tenant_meta` 상태 컬럼 추가 필요) |
| 2 | 유예 기간 | 해지 취소·데이터 반출 기간 |
| 3 | 자산 정리 | `source_meta`·`user_meta` 전체, `bundles/` 객체. 다른 테넌트에 `global`로 공유된 자산은 먼저 이전하거나 공유를 거둔다 |
| 4 | 테넌트 시크릿 | `aura-mcp-secrets`의 공통 입력값 · `secrets_ref` Secret |
| 5 | 계정·권한 전체 삭제 | `control_principals` · `local_auth_credentials` · 그룹 · ACL |
| 6 | 감사 기록 | 보존 기간 동안 비식별화해 보관한 뒤 삭제 |
| 7 | **erase 호출** | `scope=tenant` · `origin=tenant_offboarding` |
| 8 | `archive/` 객체 | erase(`scope=tenant`)가 기록된 파일을 지운다. 기록 없는 객체(`archive_files`)만 확인 후 접두사 삭제 |

---

## 구현 전에 정할 것

1. 탈퇴를 누가 시작하나 — 운영자만인가, 본인 요청도 받나.
2. 이전 대상의 기본값 — 테넌트 관리자 역할이 아직 없다.
3. 감사 기록의 보존 기간과 가명 방식.
4. 테넌트 해지 유예 기간과 데이터 반출 형식.
5. OIDC 사용자는 IdP에서 다시 로그인할 수 있다 — 탈퇴한 ID의 재가입을 막을지.
