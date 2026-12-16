# gmail — Gmail MCP 번들

agent-builder `mcp-server`의 gmail 서버를 Aura MCP 번들로 옮긴 것. **도구 이름·입력 필드는 그대로** 두어 기존 agent 지시문을 재사용할 수 있다.

| | agent-builder | Aura 번들 |
|--|--|--|
| 실행 | 전용 Express 컨테이너 | 공유 `aura-mcp-invoke(-rpc)` Function · entrypoint `main:factory` |
| 자격 증명 | agent-builder PG `mcp_info_inst.inst_mcp_config` + 이미지 내 `client_secret.json` | 번들 입력 항목 — OAuth client(관리자 공통) + refresh token(사용자 개인 시크릿) |
| Google 호출 | `googleapis` | `fetch` (deps 없음) · 메시지는 직접 RFC 2822 조립 |
| 결과 | 마크다운 텍스트 | 구조화 JSON `{ ok, tool, … }` |
| 직접 전송 | README엔 `GMAIL_ALLOW_DIRECT_SEND=false`라 적혔으나 코드는 검사 안 함 | 입력 항목 `allow_send`(기본 꺼짐) — 꺼져 있으면 `send_disabled` |
| 사용자 정보 | `oauth2.userinfo` (추가 scope 필요) | `users/me/profile` (gmail scope만 · 이름·사진 없음) |

## 도구

| 이름 | 입력 | 결과 |
|------|------|------|
| `gmail_list_emails` | `maxResults`(1–100, 기본 10) · `query` · `includeSpamTrash` | `emails[]` — id · thread_id · subject · from · to · cc · date · received_local · snippet · labels · unread |
| `gmail_search_emails` | `query`(필수) · `maxResults` · `includeSpamTrash` | list와 같음 + `query` |
| `gmail_get_email_details` | `emailId`(필수) · `format`(`full`·`minimal`·`metadata`) | `email` — 위 필드 + message_id · attachments(파일명·타입·크기) · `full`이면 body(텍스트) · body_truncated · body_chars |
| `gmail_create_draft` | `to`·`subject`·`body`(필수) · `cc` · `bcc`(쉼표 구분 문자열) · `isHtml` · `threadId` · `inReplyToMessageId` | draft_id · message_id · thread_id · 수신자 · threaded |
| `gmail_send_email` | `to`·`subject`·`body`(필수, `to`/`cc`/`bcc` 배열) · `isHtml` · `threadId` · `inReplyToMessageId` | message_id · thread_id · 수신자 — **`allow_send` 켜야 동작** |
| `gmail_get_user_info` | — | email · messages_total · threads_total |
| `gmail_get_current_time` | `timeZone` | 날짜·시간·요일 (자격 증명 불필요) |

- 본문 읽기: 중첩 multipart를 재귀로 훑어 `text/plain` 우선, 없으면 `text/html`을 텍스트로(style/script 제거·엔티티 디코드). part의 charset(EUC-KR 등)으로 디코드. `max_body_chars`(기본 8000) 넘으면 자름.
- 메일 쓰기: UTF-8 제목·한글 표시 이름은 RFC 2047 encoded-word, 본문은 `text/plain; charset=UTF-8` + base64. `isHtml`이면 `multipart/alternative`(텍스트 + HTML). `to`/`cc`/`bcc`는 문자열(쉼표 구분)·배열·`이름 <주소>` 모두 허용.
- 답장: `inReplyToMessageId`에 Gmail id(목록의 `id`)를 넘기면 원본의 `Message-ID`·`References`·`threadId`를 조회해 `In-Reply-To`/`References` 헤더와 스레드를 맞춘다. `<…@…>` 형식이면 그대로 쓴다.
- LLM이 흔히 보내는 변형(`{ id }`·`{ value }`·`{ text }`·문자열 숫자·`max_results`/`email_id`/`messageId` 별칭)은 [`lib/normalize.js`](lib/normalize.js)가 정리한다.

## 입력 항목 ([`config.schema.json`](config.schema.json))

| 항목 | 종류 | 누가 채우나 |
|------|------|-------------|
| `client_id` | 일반 | 관리자 공통 값 (사용자 덮어쓰기 허용) |
| `client_secret` | 시크릿 | 관리자 공통 Secret `aura-mcp-secrets/<name>#client_secret` |
| `refresh_token` | 시크릿 | **사용자** 개인 시크릿 → 바인딩 |
| `allow_send` | 일반(boolean) | 관리자 · 기본 `false` (사용자 변경 불가) |
| `max_body_chars` | 일반(number) | 관리자 · 기본 `8000` |
| `time_zone` | 일반 | 기본 `Asia/Seoul` |

**최소 scope:** `https://www.googleapis.com/auth/gmail.readonly`(목록·검색·본문·프로필) + `https://www.googleapis.com/auth/gmail.compose`(초안 생성·전송). `gmail.modify`·`mail.google.com`·userinfo scope는 필요 없다.

refresh token은 **같은 OAuth client**로 발급받아야 한다(다른 client의 토큰은 `invalid_grant`). 앱 안 OAuth 연결 흐름은 아직 없다([`bundle-inputs-user-secrets.md`](../../deploy/docs/bundle-inputs-user-secrets.md) Non-goals) — 1차는 [OAuth Playground](https://developers.google.com/oauthplayground/)에서 "Use your own OAuth credentials"로 조직 client를 넣고 위 두 scope로 발급한다(client의 승인된 리디렉션 URI에 `https://developers.google.com/oauthplayground` 추가 필요).

## 로컬

```bash
node main.selftest.js
```

deps 없음(Node ≥ 22 `fetch` · `Buffer`). 업로드 zip:

```bash
cd mcp_connectors/gmail && rm -f /tmp/gmail.zip && zip -r /tmp/gmail.zip main.js lib config.schema.json config.defaults.json
```

## 등록 (Admin)

1. **Secret** — 관리자 공통 Secret에 `client_secret` 키 등록(예: `google-oauth` · gcalendar와 같은 client를 써도 된다).
2. **Bundles** — Kind=`mcp` · Runtime=`nodejs` · Name=`gmail` · Version=`1` · Entrypoint=`main:factory` · 위 zip. `client_id` 값 입력 · `client_secret`에 Secret 키 연결 · 필요하면 `allow_send` 켜기 → Upload → Activate.
3. **사용자** — Chat 프로필 → 시크릿 관리에 refresh token 등록 → 빌더에서 gmail 선택 시 `refresh_token`에 연결.
4. **Egress** — `oauth2.googleapis.com` · `gmail.googleapis.com`.
5. **Agent** — `cfg.tools`에 [`register.example.json`](register.example.json) `agent_tools_fragment`.

오류 코드: `secrets_unresolved { missing }` · `google_auth_failed { reason }`(예: `invalid_grant`=토큰 만료·폐기·client 불일치) · `upstream_error { status, message }`(`status: 0`=네트워크) · `email_id_required` · `query_required` · `to_required` · `subject_required` · `body_required` · `invalid_recipient { field, value }` · `invalid_header { field }`(CR/LF 주입) · `send_disabled` · `unknown_tool`. 토큰 값은 오류·결과에 넣지 않는다.
