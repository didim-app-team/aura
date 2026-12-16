# gdrive — Google Drive MCP 번들

agent-builder `mcp-server`의 gdrive 서버를 Aura MCP 번들로 옮긴 것. **도구 이름과 입력 필드는 그대로** 두어 기존 agent 지시문을 재사용할 수 있다. 결과는 마크다운 텍스트 대신 compact JSON(`{ ok: true, tool, … }`)이다.

| | agent-builder | Aura 번들 |
|--|--|--|
| 실행 | 전용 Express 컨테이너 | 공유 `aura-mcp-invoke(-rpc)` Function · entrypoint `main:factory` |
| 자격 증명 | agent-builder PG `mcp_info_inst.inst_mcp_config` + 이미지 내 `client_secret.json` | 번들 입력 항목 — OAuth client(관리자 공통) + refresh token(사용자 개인 시크릿) |
| Google 호출 | `googleapis` | `fetch` (deps 없음) |
| 사용자 정보 | `oauth2.userinfo` (추가 scope) · 실패 시 PG 캐시 | `drive/v3/about` (drive scope만) · 저장 용량 포함 |
| 파일 읽기 | 크기 제한 없음 · 바이너리 전부 base64 | `max_read_chars` 자르기 · 텍스트는 Range 다운로드 · 바이너리는 `max_binary_bytes` 이하만 base64 |

## 도구

| 이름 | 입력 | 비고 |
|------|------|------|
| `gdrive_list_files` | `pageSize`(≤1000, 기본 10) · `orderBy`(기본 `modifiedTime desc`) · `fields` · `pageToken` | 휴지통 제외 · `next_page_token` |
| `gdrive_search_files` | `query`(필수) · `pageSize` · `fields` · `pageToken` | 아래 쿼리 규칙 · 휴지통 제외 |
| `gdrive_read_file` | `fileId`(필수) | 문서→Markdown · 시트→CSV(첫 시트) · 슬라이드→텍스트 · 드로잉→PNG base64 · Apps Script→JSON |
| `gdrive_get_file_info` | `fileId`(필수) · `fields` | 기본: 이름·형식·크기·생성/수정·소유자·상위 폴더·링크 |
| `gdrive_get_user_info` | — | 이름·이메일·저장 용량 |
| `gdrive_create_file` | `name`(필수) · `content` · `mimeType`(기본 `text/plain`) · `folderId` | 일반 파일은 `content` 필수(빈 문자열 허용) · Google 문서/시트는 content를 텍스트/CSV로 변환 생성 · 그 밖의 Google 형식은 빈 파일(`content_ignored`) |
| `gdrive_get_current_time` | `timeZone` | 자격 증명 불필요 |

`fields`를 주면 Drive 원본 형태(camelCase)로 그대로 돌려준다. 생략하면 snake_case compact view.

**검색 쿼리** ([`lib/normalize.js`](lib/normalize.js) `buildSearchQuery`):

- `*.pdf` → `name contains '.pdf'`
- Drive 쿼리 문법(검색어+연산자로 시작: `name contains '…'` · `mimeType = '…'` · `'<폴더ID>' in parents` · `sharedWithMe` …) → 그대로
- 그 밖의 평문 → `name contains '…' or fullText contains '…'` (`\`·`'` escape)
- `trashed` 조건이 없으면 `and trashed = false`. 실패 시 오류에 최종 `query`가 실린다.

LLM이 흔히 보내는 변형(`{ id }` · `{ value }` · `{ text }` · 문자열 숫자 · `file_id`/`folder_id`/`maxResults`/`q`/`fileName` 별칭)은 `normalizeDriveArgs`가 정리한다.

## 입력 항목 ([`config.schema.json`](config.schema.json))

| 항목 | 종류 | 누가 채우나 |
|------|------|-------------|
| `client_id` | 일반 | 관리자 공통 값 (사용자 덮어쓰기 허용) |
| `client_secret` | 시크릿 | 관리자 공통 Secret `aura-mcp-secrets/<name>#client_secret` |
| `refresh_token` | 시크릿 | **사용자** 개인 시크릿 → 바인딩 |
| `time_zone` | 일반 | 기본 `Asia/Seoul` |
| `max_read_chars` | 일반 (관리자) | 기본 50000 (1000–1000000) |
| `max_binary_bytes` | 일반 (관리자) | 기본 32768 · 0=바이너리 안 받음 |

**Scope:** `https://www.googleapis.com/auth/drive`. 임의 파일 읽기(`gdrive_read_file`)와 임의 폴더에 생성(`gdrive_create_file`)을 하므로 `drive.readonly`(쓰기 불가)·`drive.file`(앱이 만든 파일만)로는 부족하다. 읽기 전용으로 쓰려면 `drive.readonly` 토큰을 쓰고 agent에서 `gdrive_create_file`을 빼면 된다(생성은 `upstream_error 403`).

refresh token은 **같은 OAuth client**로 발급받아야 한다(다른 client의 토큰은 `invalid_grant`). 1차는 [OAuth Playground](https://developers.google.com/oauthplayground/)에서 "Use your own OAuth credentials"로 조직 client를 넣고 위 scope로 발급한다(client의 승인된 리디렉션 URI에 `https://developers.google.com/oauthplayground` 추가 · GCP 프로젝트에 Drive API 사용 설정).

## 로컬

```bash
node main.selftest.js
```

deps 없음(Node ≥ 22 `fetch`). 업로드 zip:

```bash
cd mcp_connectors/gdrive && rm -f /tmp/gdrive.zip && zip -r /tmp/gdrive.zip main.js lib config.schema.json config.defaults.json
```

## 등록 (Admin)

1. **Secret** — 관리자 공통 Secret에 `client_secret` 키 등록(예: `google-oauth` · gcalendar와 같은 client면 공유).
2. **Bundles** — Kind=`mcp` · Runtime=`nodejs` · Name=`gdrive` · Version=`1` · Entrypoint=`main:factory` · 위 zip. `client_id` 값 입력 · `client_secret`에 Secret 키 연결 → Upload → Activate.
3. **사용자** — Chat 프로필 → 시크릿 관리에 refresh token(scope drive) 등록 → 빌더에서 gdrive 선택 시 `refresh_token`에 연결.
4. **Egress** — `oauth2.googleapis.com`(토큰) · `www.googleapis.com`(`/drive/v3/*` · 업로드 `/upload/drive/v3/files`).
5. **Agent** — `cfg.tools`에 [`register.example.json`](register.example.json) `agent_tools_fragment`.

오류 코드: `secrets_unresolved { missing }` · `google_auth_failed { reason }`(예: `invalid_grant`) · `upstream_error { status, message }`(검색은 `query` 포함 · 네트워크 실패는 `status: 0`) · `file_id_required` · `query_required` · `name_required` · `content_required` · `unsupported_mime_type { mime_type }`(폴더·바로가기·Forms 등) · `unknown_tool`. 토큰 값은 오류·결과에 넣지 않는다.

## 미이식

- PDF·Office 파일 본문 추출(원본도 base64만) — 크기 이하면 base64, 넘으면 메타데이터만.
- 마크다운 텍스트 응답 · KST 포맷 시각(ISO 그대로 반환) · `oauth2.userinfo`의 `id`/`locale`/PG 캐시 fallback.
