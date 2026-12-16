# gcalendar — Google Calendar MCP 번들

agent-builder `mcp-server`의 gcalendar 서버를 Aura MCP 번들로 옮긴 것. **도구 이름은 그대로** 두어 기존 agent 지시문을 재사용할 수 있다.

| | agent-builder | Aura 번들 |
|--|--|--|
| 실행 | 전용 Express 컨테이너 (`:41005`) | 공유 `aura-mcp-invoke(-rpc)` Function · entrypoint `main:factory` |
| 자격 증명 | agent-builder PG `mcp_info_inst.inst_mcp_config` + 이미지 내 `client_secret.json` | 번들 입력 항목 — OAuth client(관리자 공통) + refresh token(사용자 개인 시크릿) |
| Google 호출 | `googleapis` | `fetch` (deps 없음) |
| 시간대 | `+09:00` 고정 · 뉴욕 DST 추정 | `time_zone` 설정 + `Intl` 오프셋 · 일정 생성은 `timeZone` 필드로 Google에 위임 |
| 수정 | `events.get` + `events.update` | `events.patch` (넘긴 필드만) |
| 사용자 정보 | `oauth2.userinfo` (추가 scope 필요) | `calendars/{id}` (calendar scope만) |

## 도구

| 이름 | 입력 | 비고 |
|------|------|------|
| `calendar_list_events` | `timeMin` · `timeMax` · `query` · `maxResults`(≤250) · `orderBy` · `timeZone` | timeMin 없으면 지금부터 · 반복 일정은 펼쳐서 |
| `calendar_create_event` | `title`·`startTime`·`endTime`(필수) · `description` · `location` · `timeZone` · `attendees` · `recurrence` | `YYYY-MM-DD`면 종일 |
| `calendar_update_event` | `eventId`(필수) + 바꿀 필드 | PATCH |
| `calendar_get_user_info` | — | 계정 이메일 · 캘린더 시간대 |
| `calendar_get_current_time` | `timeZone` | 자격 증명 불필요 |

LLM이 흔히 보내는 변형(`{ value }` · `{ date, time }` · unix 초 · `… KST` · `summary`/`startDate`/`fromDate` 같은 별칭)은 [`lib/normalize.js`](lib/normalize.js)가 정리한다.

## 입력 항목 ([`config.schema.json`](config.schema.json))

| 항목 | 종류 | 누가 채우나 |
|------|------|-------------|
| `client_id` | 일반 | 관리자 공통 값 (사용자 덮어쓰기 허용) |
| `client_secret` | 시크릿 | 관리자 공통 Secret `aura-mcp-secrets/<name>#client_secret` |
| `refresh_token` | 시크릿 | **사용자** 개인 시크릿 → 바인딩 |
| `calendar_id` | 일반 | 기본 `primary` |
| `time_zone` | 일반 | 기본 `Asia/Seoul` |

refresh token은 **같은 OAuth client**로 발급받아야 한다(다른 client의 토큰은 `invalid_grant`). 앱 안 OAuth 연결 흐름은 아직 없다([`bundle-inputs-user-secrets.md`](../../deploy/docs/bundle-inputs-user-secrets.md) Non-goals) — 1차는 [OAuth Playground](https://developers.google.com/oauthplayground/)에서 "Use your own OAuth credentials"로 조직 client를 넣고 scope `https://www.googleapis.com/auth/calendar`로 발급한다(client의 승인된 리디렉션 URI에 `https://developers.google.com/oauthplayground` 추가 필요).

## 로컬

```bash
node main.selftest.js
```

deps 없음(Node ≥ 22 `fetch`). 업로드 zip:

```bash
cd mcp_connectors/gcalendar && rm -f /tmp/gcalendar.zip && zip -r /tmp/gcalendar.zip main.js lib config.schema.json config.defaults.json
```

## 등록 (Admin)

1. **Secret** — 관리자 공통 Secret에 `client_secret` 키 등록(예: `google-oauth`).
2. **Bundles** — Kind=`mcp` · Runtime=`nodejs` · Name=`gcalendar` · Version=`1` · Entrypoint=`main:factory` · 위 zip. 입력 항목/기본값은 zip의 `config.schema.json`·`config.defaults.json`이 미리 채운다. `client_id` 값 입력 · `client_secret`에 Secret 키 연결 → Upload → Activate.
3. **사용자** — Chat 프로필 → 시크릿 관리에 refresh token 등록 → 빌더에서 gcalendar 선택 시 `refresh_token`에 연결.
4. **Egress** — `oauth2.googleapis.com` · `www.googleapis.com`.
5. **Agent** — `cfg.tools`에 [`register.example.json`](register.example.json) `agent_tools_fragment`.

오류 코드: `secrets_unresolved { missing }` · `google_auth_failed { reason }`(예: `invalid_grant`=토큰 만료·폐기·client 불일치) · `upstream_error { status, message }` · `title_required` · `start_end_required` · `event_id_required` · `nothing_to_update` · `unknown_tool`. 토큰 값은 오류·결과에 넣지 않는다.
