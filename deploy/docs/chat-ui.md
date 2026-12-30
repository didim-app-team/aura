# Chat UI (Aura Chat · Agent Builder + Gateway AG-UI)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #1 · #6 · #11 · #13 · #19 · §6.1.1 · §2 · §3.5 · §7.  
AuthN: [`chat-authn-edge.md`](chat-authn-edge.md) · ACL: [`chat-identity-acl.md`](chat-identity-acl.md) · History: [`chat-history-memory.md`](chat-history-memory.md) · Favorites: [`chat-favorites.md`](chat-favorites.md) · Attachments: [`chat-attachments.md`](chat-attachments.md) · Feedback: [`chat-feedback.md`](chat-feedback.md) · Self-service: [`chat-self-service.md`](chat-self-service.md) · State: [`chat-state-snapshot.md`](chat-state-snapshot.md) · P1 RTL: [`chat-rtl-p1.md`](chat-rtl-p1.md).  
와이어: [`gateway-sse-ws.md`](gateway-sse-ws.md) · [`agent-invoke-mqt.md`](agent-invoke-mqt.md).  
내부: [`../../services/chat-ui/DESIGN.md`](../../services/chat-ui/DESIGN.md).  
Admin ops / secrets: [`admin-ui.md`](admin-ui.md).  
선행: [`gateway-agent-invoke-e2e.md`](gateway-agent-invoke-e2e.md) — live pump PASS.

**참고 출처(문서만):** DidimAgentBuilder 소개서 v1.3 — **코드·UI·식별자에 `Didim*` 금지.**

**이 문서 범위:** Aura Chat SPA · **갤러리** · **CreateAgent 빌더**(테스트 채팅) · Gateway **AG-UI**(+A2UI) · nginx **bake** · AuthN 엣지 소비 · ACL 필터 · memory History · 첨부(`content_ref`) · 피드백.  
**Non-goals:** OpenAI façade · **Admin Chat** 탭 · 별도 `aura/chat-ui` Deployment · Gateway/control에 OIDC 클라이언트 내장 · `aura-llm-gateway` 변경 · **MCP/API Key·연결 테스트 UI**(→ admin-ui) · 스케줄 · ops 대시보드 · 답변 뒤 후속 질문 추천 · CopilotKit npm/Runtime · verbatim transcript SoR.  
co-located bake ≠ Admin Chat 기능.

---

## 경계

| 항목 | 값 |
|------|-----|
| 소스 | [`services/chat-ui/`](../../services/chat-ui/) |
| 배포 | `aura/admin-ui` nginx bake (`/chat/`) |
| AuthN | 엣지([`chat-authn-edge.md`](chat-authn-edge.md)) · `GET /auth/mode` · **local:** Login + JWT 세션 + 본인 비밀번호 변경 · **oidc:** local 폼 숨김·`oauth2_path` · lab Settings Bearer는 DEV만 |
| AuthZ | control ACL([`chat-identity-acl.md`](chat-identity-acl.md)) · Chat=셀프서비스 · Admin=CRUD · 계정/비번 초기화=Admin |
| 실행 | Gateway (`/agent/` → `aura-gateway`) · **AG-UI** · `verify_principal` |
| GenUI | A2UI catalog (`Citation` 포함) · catalog 밖 거부 |
| 셸 | **Gallery** · **CreateAgentModal** · **Chat** · History 사이드바 |
| 카탈로그 | `GET /v1/sources` ACL 필터 · `kind=agent` · `status=active` · 기본 `ephemeral=false` |
| 빌더 쓰기 | `POST /v1/sources`(`aura:createAgent` · `ephemeral=true`) → activate → 테스트 → publish(+visibility) · `config.tools`=`[{server, version}]`(선택 MCP · 턴마다 `tools/list`로 확장) · 도구를 고르지 않으면 `config.tools=[]`(키를 빼면 invoke가 레거시 `mcp_tool`을 붙임) · `temperature` 0..2 · `name`=자동 slug(소유자 번들 하나) · 사용자 입력 이름=`config.display_name`(겹쳐도 됨 · 화면은 `display_name ?? name`) — [`bundle-identity.md`](bundle-identity.md) |
| 에이전트 아이콘 | 이름 옆 아이콘 → 선택 팝업 · `config.icon`=기본 목록의 파일 stem(`calendar` `chart` `default` `docu` `edit` `email` `file` `folder` `hr` `news` `presentaion` `report` `search`) · 없거나 목록 밖=`default` · 갤러리 카드·에이전트 설정·History가 같은 아이콘 · 표시 전용(invoke는 읽지 않음) · 업로드·URL 없음 · 목록 요약과 게시 후 변경=[`chat-self-service.md`](chat-self-service.md) «게시 후 아이콘 변경» |
| 도구 선택 | ACL로 보이는 MCP만(외부 RAG=MCP) · Key/연결테스트=Admin |
| History | `memory_chat_sessions` 목록·rename·hide·제목 다시 만들기 · 원문+조각 `memory_chat_messages` · hydrate=라이브와 같은 화면 복원(도구 카드·A2UI · A2UI 보기 전용 · 없으면 요약+recent) |
| Favorites | `control_favorites` list/star/unstar · Gallery 토글 |
| 첨부 | `POST /v1/attachments/presign` · DragOverlay · invoke `input.attachments` |
| 셀프서비스 | `/v1/me`·groups · owner visibility/retire · 헤더 로그아웃 · **local** 비밀번호 변경(`POST /auth/password`) |
| 시크릿 | chat-ui **비포함** · Admin 안내만 |
| 스택 | Tailwind 4 · zustand · zod · RHF · lucide · cva · `react-markdown` · **Pretendard=`pretendard` npm 로컬**(CDN 금지) |
| API 오류 | sources/history/favorites/groups list는 HTTP 실패 시 **`[]`로 삼키지 않음** · `ApiError` → **`userMessageForApiError`**(Login/비밀번호 FormErrorAlert · ErrorToast 동일 카피) · wire code(`invalid_credentials` 등)는 한국어로 · 200+빈 목록만 조용한 빈 UI |

---

## ephemeral (배포 전 테스트)

| 규칙 | 값 |
|------|-----|
| 컬럼 | `source_meta.ephemeral BOOLEAN NOT NULL DEFAULT false` |
| 테스트 | INSERT `ephemeral=true` → activate → AG-UI. 테스트 턴은 History·memory capture에 남기지 않는다. 창 안 이어가기는 invoke `messages`(최근 12텍스트) |
| 갤러리 | 기본 `ephemeral=false` · 초안 필터=owner ephemeral |
| 갤러리 히어로 | 상단 제목·입력창의 대상 = 볼 수 있는 agent 중 **가장 먼저 등록(배포)된 것**(`created_at` 최소 · 초안 제외 · 초안뿐이면 초안 중 최초) — `heroAgent` · 목록 API 순서(`kind, name`)를 쓰지 않는다 |
| 갤러리 등록순 | `created_at` 오래된 것부터 (`byRegistered`) |
| 대체된 버전 | 아이콘 변경·재배포·복원으로 대체된 이전 버전은 갤러리에 없다. 새 버전은 대체한 첫 버전의 `created_at`으로 히어로·등록순 자리를 지킨다 |
| 저장(노출) | `POST …/publish` → `ephemeral=false` (+ visibility) |
| TTL | `created_at + 7d` && ephemeral → CronJob retire |

### 빌더 종료와 초안 이어쓰기

초안은 «입력정보 적용»·테스트 전송·배포 때 생성과 활성화가 모두 성공해야 저장된다. 입력 중 자동 저장은 없고 브라우저 저장소에도 남기지 않는다. 빌더는 저장 상태(저장 전 · 저장 중 · 초안 저장됨 · 저장되지 않은 변경 있음)와 저장 완료를 보여 준다. 초안을 만든 뒤 닫으면 갤러리 목록을 다시 읽는다.

**종료:** 바깥 클릭 · ESC · 상단 X · 하단 «닫기»가 같은 규칙을 따른다. 저장·테스트 실행 중에는 모두 막힌다. 게시된 에이전트의 설정 화면은 이 규칙의 대상이 아니다.

| 상태 | 동작 |
|------|------|
| 아무것도 입력하지 않은 새 빌더 · 배포/삭제 성공 뒤 자동 종료 | 확인 없이 닫힘 |
| 저장되지 않은 입력(첫 적용 전 · 적용 후 변경) | 유실 경고 확인창. 이전에 저장한 초안이 있으면 그 초안은 남는다고 알림 |
| 입력이 모두 저장됨 | 갤러리 «초안» 필터에서 카드를 눌러 다시 여는 방법을 확인창으로 안내 |

확인창의 취소 · ESC · 바깥 클릭은 입력을 유지한 채 빌더로 돌아간다. 아이콘 선택 팝업 안의 ESC · 바깥 클릭은 그 팝업만 닫는다. 아이콘과 시작 문구·추천 질문 변경도 입력 변경으로 본다.

**이어쓰기:** 소유자가 자기 초안 카드를 누르면 상세(`GET /v1/sources/:id`)를 읽은 뒤 아이콘과 시작 문구·추천 질문을 포함한 입력을 복원해 빌더를 저장된 상태로 연다. 조회에 실패하면 오류를 알리고 열지 않는다. 테스트 대화는 복원하지 않는다.

| 항목 | 규칙 |
|------|------|
| 대상 | active · ephemeral · 내 소유 · `aura:createAgent`. 빌더가 손실 없이 옮길 수 없는 초안(nodejs 외 runtime · `inputs`/`secret_refs`/`egress_hosts` · `global` 공개 · 허용 목록 밖의 `icon` · 형식에 맞지 않는 `chat_starter` · 서버 단위 `{server, version, overlay_id?, approval_required?}` 밖의 도구 형식)과 남의 초안은 기존처럼 채팅을 연다 |
| 수정 | 바꾸지 않으면 그 초안으로 테스트·배포한다. 고쳐 적용하면 같은 slug의 새 ephemeral 버전을 만들고, 폼 밖의 config 키(`model` · `sub_agents` 등)는 그대로 옮긴다 |
| 이전 버전 | 새 버전 활성화 뒤 빌더가 직전에 쓰던 버전이 아직 초안이면 retire한다(새 빌더에서도 같음). 실패하면 이전 카드가 남는다. 이 규칙 전에 쌓인 중복은 자동으로 지우지 않는다 |
| `overlay_id` | 저장된 값을 유지한다. 패널이 처음 읽은 값은 변경으로 세지 않고, 저장된 값이 없을 때만 다음 재적용에 붙인다. 패널에서 값을 저장해 연결이 바뀌면 변경이다 |
| 목록에 없는 MCP 버전 | 별도 항목으로 보여 주고, 사용자가 해제하지 않으면 원래 ref를 유지한다 |
| 삭제 | 다시 연 초안은 빌더 상단 «삭제»에서 확인 후 retire |

---

## 게시된 에이전트 수정

API·저장·권한: [`chat-self-service.md`](chat-self-service.md) «게시 후 수정 · 이력 · 복원».

| 항목 | 동작 |
|---|---|
| 수정 | owner는 «에이전트 설정»에서 이름·목표·지시사항·아이콘·시작 문구·추천 질문을 고친다. 창의성·도구·승인 설정은 잠긴다. 수정할 수 없으면 읽기 전용이고 이유를 보여 준다 |
| 상태 | 현재 버전(`v1`, `v2` …) · 배포 시각 · 배포 상태 · 미배포 수정본 유무 · 현재 배포된 내용 |
| 저장 | «수정본 저장»은 서버에만 저장한다. 다시 열면 수정본이 채워지고 «수정본 버리기»로 지운다. 만료 시각을 보여 준다 |
| 재배포 | 확인 후 입력한 내용으로 교체한다. 저장하지 않은 공개범위 변경은 먼저 적용한다. 다른 곳에서 먼저 바뀌었으면 최신 버전을 다시 불러온다 |
| 이력·복원 | 오른쪽 «변경 이력» 탭. 이전 버전을 골라 확인하면 새 버전으로 복원한다 |
| 영향 안내 | 설정 화면과 재배포·복원 확인에 표시: 기존 대화도 다음 메시지부터 적용 · 지난 답변 유지 · 이전 대화와 기억의 영향 · 공유 중이면 다른 사용자에게도 적용 |
| 대화 | 메시지를 보내기 직전과 탭 복귀 때 목록을 다시 읽어 대체한 최신 버전을 쓴다. 조회에 실패하면 가진 목록을 쓴다. 설정 화면의 테스트 대화는 현재 배포 버전으로 한다 |

---

## 새 대화 시작 화면

저장 형식·상한·서버 검사: [`chat-self-service.md`](chat-self-service.md) «시작 문구 저장».

| 항목 | 동작 |
|---|---|
| 표시 | 갤러리 카드 · «새 채팅» · 배포 직후로 연 빈 대화에 시작 문구와 추천 질문을 보여 주고 첫 메시지를 보내면 사라진다. History에서 연 대화에는 불러오는 중이거나 비어 있어도 없다 |
| 내용 | 소유자가 정한 `config.chat_starter`를 먼저 쓴다. 비어 있는 쪽(문구 또는 질문 목록)은 현재 버전의 이름과 `config.goal`로 만든 기본값을 쓴다. 지시사항과 아이콘은 보지 않고 에이전트·LLM을 호출하지 않는다 |
| 기본 문구 | `안녕하세요! <이름> 에이전트입니다.` / `제가 맡은 일은 「<목표>」입니다.` / `아래에서 질문을 고르거나 직접 입력해 보세요.` 이름이 «에이전트»·«agent»로 끝나면 «에이전트»를 덧붙이지 않는다 |
| 기본 질문 | `「<목표>」 관련해서 무엇부터 시작하면 좋을까요?` · `「<목표>」에 대해 핵심만 정리해 주세요.` · `「<목표>」 관련해서 제가 알려 드려야 할 정보는 무엇인가요?` |
| 길이 | 공백을 하나로 줄이고 목표 끝 마침표를 뺀다. 이름 40자 · 문구 속 목표 120자 · 질문 속 목표 40자를 넘으면 `…`로 줄인다 |
| 예외 | 목표가 없거나 상세 조회가 실패하면(다른 테넌트의 platform 에이전트 포함) 인사와 마지막 줄만 두고 질문은 `어떤 일을 도와줄 수 있나요?` · `어떻게 질문하면 가장 도움이 될까요?`다. 입력은 막지 않는다. `aura:createAgent`가 아니면 저장된 `chat_starter`를 무시한다 |
| 버전 | 실제 전송 대상 버전의 상세만 쓴다. 재배포·복원·탭 복귀로 버전이 바뀌면 다시 읽는다. 응답을 기다리는 동안 문구를 비워 둔다 |
| 선택 | 마우스·키보드로 고르면 입력창을 그 질문으로 채우고 포커스만 옮긴다. 전송은 사용자가 한다 |
| 격리 | 일반 텍스트로만 그린다. `messages` · History · 기억 · invoke에 넣지 않는다 |
| 편집 | 빌더와 «에이전트 설정»의 선택 입력. 문구 300자 · 질문 4개 · 각 100자. 미리보기를 보여 준다. 직접 쓴 뒤 목표가 바뀌면 문구는 유지하고 «기본값으로 되돌리기»를 안내한다 |

---

## MCP 버전 고정 (사용자 가시성 한계)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #19. 이 절은 그 계약이 **사용자에게 어떻게 보이는지**와 Chat 쪽 대응만 다룬다.

**현재 동작:** 빌더는 MCP를 **이름**(`ToolSelectCard`)으로만 보여 준다. 저장 시 그 순간 `listActiveMcpSources`가 돌려준 행의 `version`이 `config.tools=[{server, version}]`에 들어가고, 이후 바뀌지 않는다. 도구를 고르지 않으면 `config.tools=[]`다. 사용자는 이 버전을 보지도 고르지도 않는다.

**결과 (알려진 한계):**

| 상황 | 사용자가 보는 것 | 실제 |
|------|------------------|------|
| MCP `search` V1 시점에 에이전트 A, V2 시점에 B 생성 | 같은 프롬프트·같은 도구 `search`를 고른 **같은 구성의 두 에이전트** | A=`search@V1` · B=`search@V2` — 툴 목록·인자·결과가 다를 수 있음 |
| `search` V2에 버그·보안 수정 | A도 고쳐졌으리라 기대 | A는 계속 V1. 갱신 수단은 새 agent version뿐 |
| 관리자가 `search` V1 retire | 멀쩡하던 A가 갑자기 그 도구를 못 씀 | A의 턴 시작 `tools/list` 실패 → 그 서버 툴 0개로 턴 진행 · 쓰지 못한 서버를 답변에 표시 |

"같은 에이전트 두 개"가 아니라 **"사용자 눈에 구성이 같은 두 에이전트가 다른 도구 동작을 가진다"**가 정확한 표현이다. 고정 자체는 의도한 설계(재현성·감사)이며, 문제는 그 차이가 **보이지 않는다**는 점이다.

**완화책 후보 (미결정 · 채택 시 [ROADMAP.md](../../ROADMAP.md)):**

1. 에이전트 상세/편집 화면에 도구별 버전(또는 등록일) 표시 — 가장 싸다.
2. 갤러리 카드에 "도구 업데이트 있음" 배지(고정 version < 같은 이름의 최신 active) + "최신 도구로 새 버전 만들기".
3. 고정 MCP version이 retire되면 카드·채팅에 경고 표시(조용한 툴 0개 대신).
4. 정책 변경(MCP를 floating으로) — 재현성을 잃으므로 채택하려면 ARCHITECTURE §1 #19를 먼저 고친다.

---

## nginx path

| Path | 대상 |
|------|------|
| `/` | admin-ui ops SPA |
| `/chat/` | chat-ui SPA (`base: '/chat/'`) |
| `/auth/` 또는 `/oauth2/` | 엣지 AuthN |
| `/v1/` | `aura-control-admin` |
| `/agent/` | `aura-gateway` (`proxy_buffering off` · SSE/WS) |
| `/healthz` | nginx 200 |

외부 접속(lab): Cloudflare Tunnel in-cluster → 동일 nginx origin — [`cloudflare-tunnel-admin-ui.md`](cloudflare-tunnel-admin-ui.md).

---

## Wire (브라우저)

```text
POST /agent/v1/agent/invoke
  → 202 { run_id, protocol: "ag-ui", ... }

WS /agent/v1/runs/:run_id/ws   (권장)
  또는 SSE /events + POST /control

하향: RUN_STARTED | TEXT_MESSAGE_* | TOOL_CALL_* | STATE_SNAPSHOT | CUSTOM(a2ui|hitl|tools.unavailable|answer.truncated|answer.sources) | RUN_FINISHED|RUN_ERROR (+seq)
상향: cancel | hitl.resume | tool_result | a2ui.action
재연결: GET /events?after_seq=<n>
```

**시간대:** 모든 invoke가 `forwardedProps.timezone`에 브라우저의 IANA 시간대를 싣는다(`ag-ui-client` · 에이전트의 현재 시각 블록용 — [`agent-inject-contract.md`](agent-inject-contract.md) «현재 시각»).  
**대화 이력:** invoke body 최상위 `messages` = 현재 스레드의 이전 턴(user·assistant **텍스트만**) + 현재 user 입력(AG-UI `RunAgentInput` 규약 · Gateway pass-through). 같은 세션 스레드일 때만 · 최근 **12**개 · **메인 채팅과 빌더 테스트 창 모두**. 에이전트가 LLM 대화 이력으로 쓴다(메모리 recall은 별도 system 슬롯 · 이력이 있으면 이번 세션 요약 블록은 생략 — [`agent-inject-contract.md`](agent-inject-contract.md) «시스템 프롬프트 조립»). 배포 전 빌더 테스트 대화는 사이드바 History에 나오지 않고, 이후 다른 대화의 recall에도 쓰이지 않는다. 배포 뒤 메인 채팅만 History에 남는다.  
Stop = cancel(+Abort). 채팅 UX = HITL · 툴 카드 · frontend tools · `after_seq` · 👍👎 · 첨부 · **messageId 버블** · **STATE_SNAPSHOT 패널**.  
**끝나지 못한 실행:** `RUN_ERROR` · 종료 이벤트 없이 끊긴 스트림 · 사용자 중단은 답변 끝에 안내 문장(`notice`)으로 표시하고, 실행 중이던 도구 카드는 «결과 없음»으로 닫는다. 문장은 오류 코드로 고르며(`lib/run-error.ts`) **오류 원문은 화면에 내지 않는다**. `CUSTOM tools.unavailable`은 쓰지 못한 도구 서버를 표시하고, `CUSTOM answer.truncated`는 답이 길이 한도에서 끝났음을 표시한다(둘 다 기록에서 다시 열어도 같음). 안내 문장은 대화 이력으로 보내지 않는다.  
**답변 출처:** `CUSTOM answer.sources`가 있는 답변은 끝에 출처 목록이나 «외부 출처 미조회»를 보여 주고 본문의 `[1]`을 같은 답변의 항목에 연결한다 — [`chat-answer-sources.md`](chat-answer-sources.md).  
**도구 승인 카드:** `hitl.request`(reason=`tool_call`)는 도구·인자·등급·만료 카운트다운을 보여 주고 승인/편집 후 승인/거부를 `hitl.resume`으로 보낸다. 빌더 MCP 도구 목록에 유효 모드 배지와 «실행 전 승인» 토글(조임만) — [`hitl-approval.md`](hitl-approval.md) §3.6 · §4.3.1.  
재연결: `subscribeRun` → `GET /events?after_seq=` (새 invoke 금지). Frontend tool=`complete`만.  
Settings=`aura.chat.settings` localStorage — **lab only** (`import.meta.env.DEV` 또는 `VITE_AURA_CHAT_LAB=1`).  
**local Prod:** Login(Tenant **name** 또는 UUID · username/password) → `aura.chat.session`(`token`·`tenant_id` UUID·`principal_id`) · API=`Authorization: Bearer <JWT>`.  
**oidc:** local Login/비밀번호 UI 비노출 · 미인증 시 `oauth2_path` · 로그아웃=`oauth2_path`.  
계정 생성·비밀번호 초기화는 Admin ACL([`admin-acl-crud.md`](admin-acl-crud.md)) — Chat 비포함.
**MCP 입력값:** 헤더 메뉴 **시크릿 관리**(`MySecretsPanel` · `/v1/me/secrets` · 값 write-only) · 빌더에서 고른 MCP 아래 **내 값** 패널(`McpInputsPanel` · `/v1/me/inputs/{source_id}` · 내 바인딩=같은 MCP **버전**을 쓰는 내 에이전트 전체 · 새 버전은 다시 입력) · 채팅 전 점검(`/v1/me/inputs/check` · 빠진 필수 항목 배너) · 도구 카드 `inputs_required`/`secrets_personal_unresolved` 안내 — [`bundle-inputs-user-secrets.md`](bundle-inputs-user-secrets.md) §6.2–6.4.

---

## Commands

```bash
bash deploy/scripts/check-chat-ui.sh
bash deploy/scripts/check-chat-authn-edge.sh
bash deploy/scripts/check-chat-identity-acl.sh
bash deploy/scripts/check-chat-history-memory.sh
bash deploy/scripts/check-chat-self-service.sh
bash deploy/scripts/check-chat-state-snapshot.sh
bash deploy/scripts/check-chat-rtl.sh
(cd services/chat-ui && npm test && npm run build)
bash deploy/scripts/smoke-admin-register-invoke.sh
bash deploy/scripts/smoke-gateway-agent-invoke.sh
bash deploy/scripts/smoke-lab-e2e.sh
```

Live Chat wire 게이트: [`lab-e2e-suite.md`](lab-e2e-suite.md) · [`gateway-agent-invoke-e2e.md`](gateway-agent-invoke-e2e.md) · SSE.
