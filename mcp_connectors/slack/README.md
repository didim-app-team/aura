# slack — Slack MCP 번들

agent-builder `mcp-server`의 slack 서버를 Aura MCP 번들로 옮긴 것. **도구 이름·입력 필드는 그대로** 두어 기존 agent 지시문을 재사용할 수 있다.

| | agent-builder | Aura 번들 |
|--|--|--|
| 실행 | 전용 Express 컨테이너 (`:21002`) | 공유 `aura-mcp-invoke(-rpc)` Function · entrypoint `main:factory` |
| 자격 증명 | agent-builder PG `mcp_info_inst.inst_mcp_config` (사용자별 JSON) | 번들 입력 항목 — 봇 토큰(시크릿) + 팀 ID·허용 채널(일반 값) |
| Slack 호출 | `fetch` + 원본 응답 그대로 반환 | `fetch` (deps 없음) · 필요한 필드만 추린 JSON |
| 채널 범위 | `slack_channel_ids`는 목록 조회에만 적용 | **모든 채널 도구**에 적용 (`channel_not_allowed`) |
| 오류 | 예외(`Slack API error (…)`) · Slack `ok:false`는 그대로 통과 | `slack_error { reason }` · `upstream_error { status, retry_after }` |

## 도구

| 이름 | Slack 메서드 | 입력 | 비고 |
|------|--------------|------|------|
| `slack_list_channels` | `conversations.list` (GET) · 범위 지정 시 `conversations.info` | `limit`(≤200, 기본 100) · `cursor` | 공개·비보관 채널 · 범위 지정 시 그 채널만(`unavailable`에 보관/없음 표시) |
| `slack_post_message` | `chat.postMessage` (POST JSON) | `channel_id` · `text` | |
| `slack_reply_to_thread` | `chat.postMessage` (POST JSON) | `channel_id` · `thread_ts` · `text` | |
| `slack_add_reaction` | `reactions.add` (POST JSON) | `channel_id` · `timestamp` · `reaction` | `:thumbsup:`처럼 콜론이 붙어 와도 벗긴다 |
| `slack_get_channel_history` | `conversations.history` (GET) | `channel_id` · `limit`(≤200, 기본 10) · `cursor` | `has_more` · `next_cursor` |
| `slack_get_thread_replies` | `conversations.replies` (GET) | `channel_id` · `thread_ts` · `limit`(≤200, 기본 100) · `cursor` | 부모 메시지 포함 |
| `slack_get_users` | `users.list` (GET) | `limit`(≤200, 기본 100) · `cursor` | |
| `slack_get_user_profile` | `users.profile.get` (GET) | `user_id` | 사용자 지정 필드는 `{ 라벨: 값 }` |

`thread_ts`·`timestamp`가 점 없는 숫자(`1234567890123456`)로 오면 뒤 6자리 앞에 점을 넣는다(원본 도구 설명이 모델에게 시키던 변환을 코드로 옮김). 결과는 `{ ok: true, tool, … }` — 채널은 `id·name·is_private·is_archived·num_members·topic·purpose`, 메시지는 `ts·user·bot_id·subtype·text·thread_ts·reply_count·reactions{name,count}·files{name,title}`, 사용자는 `id·name·real_name·display_name·title·is_bot·deleted·tz`만 남긴다(blocks·아이콘·이미지 URL 등 제외).

## 입력 항목 ([`config.schema.json`](config.schema.json))

| 항목 | 종류 | `user_editable` | 누가 채우나 |
|------|------|-----------------|-------------|
| `slack_bot_token` | 시크릿 · 필수 · `^xox[bp]-` | ✔ | 관리자 공통 Secret `aura-mcp-secrets/<name>#slack_bot_token` **또는** 사용자 개인 시크릿 |
| `slack_team_id` | 일반 · 선택 · `^[TE][A-Z0-9]+$` | ✔ | Enterprise Grid 조직 토큰일 때만. 개인 토큰을 쓰는 사용자는 자기 워크스페이스 ID로 덮어쓸 수 있다 |
| `slack_channel_ids` | 일반 · 선택 · 쉼표 목록 | **✘ (관리자 전용)** | 관리자 |

**왜 `slack_channel_ids`는 관리자 전용인가.** 이 값은 "에이전트가 어느 채널에 읽고 쓸 수 있는가"를 묶는 **제한**이다. [`bundle-inputs-user-secrets.md`](../../deploy/docs/bundle-inputs-user-secrets.md) §1.1의 `api_base`와 같은 논리로, 사용자가 덮어쓸 수 있으면 빈 값이나 다른 채널로 바꿔 제한을 그대로 풀 수 있다. 그래서 잠그고, 값은 관리자만 정한다(비우면 토큰이 접근 가능한 모든 채널). 사용자가 개인 토큰으로 `slack_bot_token`을 덮어써도 이 범위는 그대로 적용된다.

`slack_team_id`는 원본에서 필수였지만 Slack은 일반 워크스페이스 토큰에 `team_id`를 요구하지 않으므로 선택으로 바꿨다. `config.defaults.json`은 비어 있다(기본값이 필요한 항목 없음).

토큰은 원본처럼 사용자별로 받을 수도(개인 시크릿 바인딩), 조직 봇 하나를 관리자 공통 Secret으로 둘 수도 있다. 1차 권장은 **조직 봇 토큰 + 관리자 채널 범위**다 — 봇이 초대된 채널에만 접근하므로 범위 관리가 쉽다.

## 로컬

```bash
node main.selftest.js
```

deps 없음(Node ≥ 22 `fetch`). 업로드 zip:

```bash
cd mcp_connectors/slack && rm -f /tmp/slack.zip && zip -r /tmp/slack.zip main.js lib config.schema.json config.defaults.json
```

## 등록 (Admin)

1. **Slack 앱** — [api.slack.com/apps](https://api.slack.com/apps)에서 앱 생성 → Bot Token Scopes: `channels:read` · `channels:history` · `chat:write` · `reactions:write` · `users:read` · `users.profile:read`(+ 이메일이 필요하면 `users:read.email`) → 워크스페이스에 설치 → `xoxb-` 토큰. 봇을 쓸 채널에 초대(`/invite @앱`) — 안 하면 `not_in_channel`.
2. **Secret** — 관리자 공통 Secret에 `slack_bot_token` 키 등록(예: `slack-bot`).
3. **Bundles** — Kind=`mcp` · Runtime=`nodejs` · Name=`slack` · Version=`1` · Entrypoint=`main:factory` · 위 zip. 입력 항목은 zip의 `config.schema.json`이 미리 채운다. `slack_bot_token`에 Secret 키 연결 · 필요하면 `slack_channel_ids` 입력 → Upload → Activate.
4. **사용자(선택)** — 개인 토큰을 쓰려면 Chat 프로필 → 시크릿 관리에 등록 → 빌더에서 slack 선택 시 `slack_bot_token`에 연결.
5. **Egress** — `slack.com`.
6. **Agent** — `cfg.tools`에 [`register.example.json`](register.example.json) `agent_tools_fragment`.

오류 코드: `secrets_unresolved { missing }` · `slack_error { reason }`(Slack의 HTTP 200 `ok:false` — 예: `invalid_auth` · `token_revoked` · `not_in_channel` · `channel_not_found` · `missing_scope` · `already_reacted`) · `upstream_error { status, retry_after? }`(HTTP 오류 · 429는 `Retry-After` 초) · `upstream_error { status: 0, reason: network_error }` · `channel_not_allowed { channel }` · `channel_id_required` · `text_required` · `thread_ts_required` · `timestamp_required` · `reaction_required` · `user_id_required` · `unknown_tool`. 토큰 값은 오류·결과에 넣지 않는다.

## 원본 대비 바뀐 점

- 채널 범위를 목록뿐 아니라 쓰기·읽기 도구 전부에 적용(원본은 `slack_list_channels`에만 적용돼 다른 채널에 그대로 쓸 수 있었다). 범위 밖 채널은 Slack을 호출하지 않고 거부.
- Slack `ok:false`(HTTP 200)를 성공처럼 반환하던 것을 `slack_error`로 매핑. 429의 `Retry-After` 전달.
- 범위 지정 시 `conversations.info` 응답 본문을 이미 읽은 뒤 `response.text()`를 다시 읽던 버그 제거 · 조회 실패한 채널을 조용히 버리지 않고 `unavailable`로 보고 · `limit` 적용.
- 설정 JSON 파싱 실패 시 문자열 전체를 토큰·팀·채널 값에 넣던 폴백 제거(입력 항목으로 대체).
- `slack_team_id` 필수 → 선택(설정 시에만 `team_id` 전달).
- `conversations.history` limit 상한(200) · `slack_get_thread_replies`·`slack_get_channel_history`에 선택 `cursor`(+replies `limit`) 추가 — 원본은 첫 페이지만 반환.
- 리액션 이름의 콜론 제거 · 점 없는 ts 정규화.
- 원본의 `auth.test` 토큰 검증(등록 라우트용)·Prometheus 지표·세션 관리는 옮기지 않았다(공유 Function이 담당하거나 불필요).
