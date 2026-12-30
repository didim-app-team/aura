# Chat UI (내부 설계)

계약·path: [`../../deploy/docs/chat-ui.md`](../../deploy/docs/chat-ui.md).  
AuthN: [`../../deploy/docs/chat-authn-edge.md`](../../deploy/docs/chat-authn-edge.md).  
ACL: [`../../deploy/docs/chat-identity-acl.md`](../../deploy/docs/chat-identity-acl.md).  
History: [`../../deploy/docs/chat-history-memory.md`](../../deploy/docs/chat-history-memory.md).  
Gateway: [`../../deploy/docs/gateway-sse-ws.md`](../../deploy/docs/gateway-sse-ws.md).

**참고 출처(문서만):** DidimAgentBuilder 소개서 · [`docs/asset/`](docs/asset/) · [`docs/screenshots/`](docs/screenshots/) — 코드/UI에 `Didim*` 금지. `docs/asset` 직접 import·빌드 연결 금지.

**이 문서 범위:** Vite SPA · Gallery · CreateAgentModal · AG-UI · A2UI · History 사이드바 · 첨부 · 피드백 · ephemeral publish · Visual shell.  
**Non-goals:** Admin ops 셸 · secrets Key UI · Gateway/control OIDC 내장 · CopilotKit · 스케줄 · verbatim transcript.

---

## Visual parity

룩·카피·아이콘·폰트는 스크린샷과 동일하게. 기능·프로토콜은 Aura 계약.

| 축 | 값 |
|----|-----|
| brand / accent | `#4F6FF6` (hover `#3A56D8`, press `#273EBB`) |
| ink / sidebar | `#292D30` |
| muted / tertiary | `#6A6F77` / `#A4A9AC` |
| content bg | `#F2F3F7` |
| border | `#C2C6C7` / `#E2E2E2` |
| radius | `0.5rem` |
| header | 65px |
| sidebar | `w-72` ↔ `w-20` |
| font | Pretendard |
| icons | `src/assets/icons/` (docs 복사 · 워드마크=Aura 텍스트) |

셸: LeftSidebar(검색+**History 실데이터**) + Header + Content. 알림 벨은 스텁 가능.  
AG-UI / A2UI / HITL·툴 카드 **스키마 변경 없음**.

---

## 스택 (admin-ui 정렬)

| 패키지 | 용도 |
|--------|------|
| Tailwind 4 + `@tailwindcss/vite` | 셸 · `--aura-chat-*` 토큰 |
| `pretendard` npm (dynamic subset) | 본문 글꼴 · CDN 금지 · Vite 번들 |
| `clsx` · `tailwind-merge` · `cva` | `cn()` · Button |
| `lucide-react` | 보조 아이콘 |
| `zustand` · `zod` · RHF | settings · builder 폼 |
| `react-markdown` · `remark-gfm` | assistant 텍스트 |

---

## 모듈

| 경로 | 역할 |
|------|------|
| `src/lib/ag-ui-client.ts` | AG-UI SSE · uplink · `lastSeq` |
| `src/lib/a2ui-renderer.ts` | A2UI catalog(+`Citation`) |
| `src/lib/frontend-tools.ts` | 브라우저 allowlist → `tool_result` |
| `src/lib/api-error.ts` | HTTP `ApiError` · `userMessageForApiError`(Login·토스트 공통 카피) |
| `src/components/FormErrorAlert.tsx` | 인라인 폼 오류(ErrorToast와 동일 보이스) |
| `src/lib/sources.ts` | list/create/activate/publish(+visibility) · list는 실패 시 throw |
| `src/lib/chat-history.ts` | memory sessions list/rename/hide/hydrate · list 실패 throw · `touchChatHistory`(전송 즉시 pending 행)·`mergeChatHistory`(재조회 병합)·`restoredContent`(저장 조각→라이브와 같은 content · A2UI는 같은 카탈로그로 재생)·`resummarizeChatHistory` |
| `src/lib/favorites.ts` | `control_favorites` list/star/unstar/toggle |
| `src/lib/acl-filters.ts` | 갤러리 필터(visibility/owner/draft) · 정렬(등록순·이름순·즐겨찾기 우선) · 권한 미리보기 문구 · P1 RTL [`chat-rtl-p1.md`](../../deploy/docs/chat-rtl-p1.md) |
| `src/lib/attachments.ts` | MIME/한도 ·presign 업로드 · invoke metas |
| `src/lib/feedback.ts` | 👍👎 list/upsert/clear/toggle |
| `src/components/DragOverlay.tsx` | 드래그 앤 드롭 첨부 |
| `src/lib/settings.ts` | zod · localStorage · `isChatLabMode` (DEV/`VITE_AURA_CHAT_LAB`) |
| `src/lib/auth-session.ts` | `/auth/mode` · Login · JWT `aura.chat.session` · `POST /auth/password` |
| `src/lib/create-agent-form.ts` | dirty fingerprint(아이콘·시작 문구 포함) → 새 ephemeral version · `formFromAgentConfig`(편집 모드 prefill: `system_prompt`=goal+`\n\n`+지시사항) |
| `src/lib/agent-icon.ts` · `src/components/AgentIconPicker.tsx` | 아이콘 allowlist·`default` 폴백·SVG 매핑 / 아이콘 선택 팝업 |
| `src/lib/agent-version.ts` | `activeAgentVersion` · `collapseReplacedAgents`(대체된 버전 숨김 · 첫 등록 시각 유지) · `replaceAgentIcon`(게시 후 아이콘 변경 순서 — [`chat-self-service.md`](../../deploy/docs/chat-self-service.md)) · `latestAgentVersion`(전송 직전 목록 재조회) |
| `src/lib/agent-edit.ts` · `src/components/AgentEditPanel.tsx` | 게시 후 수정 클라이언트(`inherit_change` · `include=versions`)·검증·안내 문구 / `useAgentEdit` 상태와 상태·이력·확인 UI([`chat-ui.md`](../../deploy/docs/chat-ui.md) «게시된 에이전트 수정») |
| `src/lib/chat-starter.ts` · `src/components/ChatStarter.tsx` | 시작 문구 기본값 규칙·`chat_starter` 정규화·표시 판정·버전 id가 맞는 상세 선택 / `useChatStarter`(실행용 `agentCfg`와 분리해 대상 버전 상세 조회)·시작 화면·편집과 미리보기([`chat-ui.md`](../../deploy/docs/chat-ui.md) «새 대화 시작 화면») |
| `src/lib/builder-draft.ts` | 빌더 저장 상태·종료 판정 · 초안 이어쓰기 대상 판별·복원 · 저장된 도구 ref/`overlay_id` 유지 · 대체된 초안 retire |
| `src/lib/time-format.ts` | 사이드바 "N분 전" · 메시지 헤더 시각 |
| `src/lib/remember-login.ts` | 로그인 "아이디 저장"(tenant+username만 · 비밀번호 저장 금지) |
| `src/stores/settings.ts` | zustand |
| `src/components/LoginForm.tsx` | local AuthN 로그인 (`mode=local`) |
| `src/components/ChangePasswordForm.tsx` | 본인 비밀번호 변경 |
| `src/components/shell/*` | ChatShell · AppSidebar(가운데 로고 · 기록 아바타+상대시간 · hover ⋯ 이름 바꾸기/숨기기) · AppHeader(채팅: 제목 ⋮[에이전트 설정·즐겨찾기] + 테두리형 새 채팅) |
| `src/components/Gallery.tsx` | 히어로·필터칩·정렬 메뉴·카드(설명·초안/공개범위 배지)·즐겨찾기 — 공개범위 변경·삭제는 카드에 두지 않음 |
| `src/components/CreateAgentModal.tsx` | 스플릿 빌더+테스트 · MCP 선택 · 창의성 · 공유 및 권한 카드 · 배포 확인 · 아이콘 선택 · **편집 모드**(`agent` prop: owner 이름·목표·지시사항·아이콘·시작 문구 수정과 재배포 · 창의성·도구 변경불가 · 공개범위 저장·삭제 · ☆) · **초안 이어쓰기**(`draft` prop: 상세 조회가 끝난 초안) · 저장 상태 표시 · 종료 확인 |
| `src/components/ConfirmDialog.tsx` | 배포·삭제·빌더 종료 확인 다이얼로그 |
| `src/components/ToolApprovalPanel.tsx` · `src/lib/tool-approval.ts` | 빌더 도구별 유효 모드 배지·«실행 전 승인» → `cfg.tools[].approval_required` ([`hitl-approval.md`](../../deploy/docs/hitl-approval.md) §3.5) |
| `src/components/MessageThread.tsx` | 어시스턴트=말풍선 없음(로고+시각) · 유저=연회색 버블 · 툴=알약 칩(클릭 시 입력/결과) · HITL(번들 요청=`HitlForm` · 도구 승인=`ApprovalCard.tsx`) · A2UI(`restored` 메시지는 보기 전용 · 버튼 비활성) · 👍👎 |
| `src/lib/answer-sources.ts` · `src/components/AnswerSources.tsx` | 출처 이벤트·조각 검증 · remark 플러그인으로 인용 번호 판정 · 복사 문구 / 출처 패널과 같은 답변 안 이동 — [`chat-answer-sources.md`](../../deploy/docs/chat-answer-sources.md) |
| `src/components/StatePanel.tsx` | `STATE_SNAPSHOT` wholesale JSON 패널 |
| `src/components/Composer.tsx` | 입력 · 첨부 · 원형 전송(↑)/중지(■) |
| `src/components/ErrorToast.tsx` | 우상단 오류(+복사) |
| `src/App.tsx` | Gallery \| Chat 셸 |

### ephemeral 테스트 경로

1. 폼 적용/테스트: `POST /v1/sources` (`aura:createAgent`, `ephemeral=true`) → activate → Gateway. 도구를 고르지 않으면 `config.tools=[]`를 저장한다(키 생략 금지 · invoke `[]`=도구 없음). 테스트 턴은 History·capture에 남기지 않고, 창 안에서는 invoke `messages`로 이어간다.  
2. **Publish:** visibility + `ephemeral=false`. 이후 메인 채팅만 History에 남는다.  
3. cfg 변경(dirty fingerprint): **새 version** + ephemeral (캐시 hit 금지).  
4. 재연결: `subscribeRun(runId, afterSeq)` — GET `/events`만 (새 invoke 금지).  
5. Frontend tool: `status === 'complete'`만.  
6. Lab Settings: `isChatLabMode`일 때만 `LAB_DEFAULTS`/SettingsDrawer.

### 빌더 종료와 초안 이어쓰기

사용자에게 보이는 규칙은 [`chat-ui.md`](../../deploy/docs/chat-ui.md) «빌더 종료와 초안 이어쓰기».

1. 네 종료 경로는 `requestClose` 하나로 모인다. 판정은 `builderCloseAction`(빈 폼 = 이름 없음 + 초기 fingerprint). 배포·삭제 성공은 `onClose`를 직접 부른다. 아이콘 선택 팝업이 열려 있으면 그 팝업만 닫힌다. 편집 모드는 기존 동작을 유지한다.
2. `App`은 내 소유 ephemeral 카드일 때만 상세를 조회하고(`resolveDraftSelection`), 대상이면 `draft` prop으로 빌더를 연다. 그래서 빌더가 요약 값으로 열리는 구간이 없다.
3. 아이콘을 포함해 복원한 값의 fingerprint를 `appliedFp`로 둔다. fingerprint의 overlay는 `name@version` 키이고, overlay·승인은 선택된 도구만 센다.
4. 폼 밖 config 키는 `createCreateAgentSource`의 `baseConfig`로 새 버전에 옮긴다.

---

## Commands

```bash
cd services/chat-ui
npm ci
npm test
npm run build
```
