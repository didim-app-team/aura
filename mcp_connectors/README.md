# mcp_connectors

외부 SaaS(구글 캘린더·드라이브·지메일·노션·슬랙 …)를 호출하는 **Aura MCP 번들** 모음. 각 폴더가 Admin → Bundles에 올리는 zip 하나다(공유 `aura-mcp-invoke` Function · entrypoint `main:factory`).

## 규칙

- 폴더 하나 = 번들 하나: `main.js` · `lib/` · `config.schema.json`(입력 항목) · `config.defaults.json` · `main.selftest.js` · `register.example.json` · `README.md`.
- **deps 없음** — 공유 Function allowlist([`scaffolds/ALLOWED_PACKAGES.md`](../scaffolds/ALLOWED_PACKAGES.md))만. 외부 API는 `fetch`로 직접 호출. PG 금지.
- 자격 증명은 번들 입력 항목으로만 받는다 — 조직 공통 값은 관리자, 개인 토큰은 사용자 개인 시크릿([`bundle-inputs-user-secrets.md`](../deploy/docs/bundle-inputs-user-secrets.md)). cfg·코드·로그·결과에 토큰을 넣지 않는다.
- 번들끼리 코드를 import하지 않는다(zip 단독 로드). 공통 코드가 필요하면 각 `lib/`에 복사한다.
- `external_rags/`(외부 RAG 엔진 설치·URL 등록)와 `scaffolds/`(새 번들 시작 템플릿)와 섞지 않는다.

## 번들

| 이름 | 자격 증명 | 도구 | Egress |
|------|------|------|--------|
| [`gcalendar/`](gcalendar/) | Google OAuth (client + 개인 refresh token) | `calendar_list_events` · `calendar_create_event` · `calendar_update_event` · `calendar_get_user_info` · `calendar_get_current_time` | `oauth2.googleapis.com` · `www.googleapis.com` |
| [`gdrive/`](gdrive/) | Google OAuth · scope `drive` | `gdrive_list_files` · `gdrive_search_files` · `gdrive_read_file` · `gdrive_get_file_info` · `gdrive_create_file` · `gdrive_get_user_info` · `gdrive_get_current_time` | `oauth2.googleapis.com` · `www.googleapis.com` |
| [`gmail/`](gmail/) | Google OAuth · scope `gmail.readonly`+`gmail.compose` · **`allow_send` 기본 꺼짐** | `gmail_list_emails` · `gmail_search_emails` · `gmail_get_email_details` · `gmail_create_draft` · `gmail_send_email` · `gmail_get_user_info` · `gmail_get_current_time` | `oauth2.googleapis.com` · `gmail.googleapis.com` |
| [`slack/`](slack/) | `slack_bot_token` · 허용 채널(관리자 전용) | `slack_list_channels` · `slack_post_message` · `slack_reply_to_thread` · `slack_add_reaction` · `slack_get_channel_history` · `slack_get_thread_replies` · `slack_get_users` · `slack_get_user_profile` | `slack.com` |
| [`notion/`](notion/) | `notion_api_key` (내부 통합 토큰) | `API-*` 19종 (원본 OpenAPI 프록시와 같은 이름 · 정적 표 `lib/tools.js`) | `api.notion.com` |
| [`tavily/`](tavily/) | `tavily_api_key` (조직 공통 또는 개인) | `tavily-search` · `tavily-extract` · `tavily-crawl` · `tavily-map` | `api.tavily.com` |
| [`didimrag/`](didimrag/) | 관리자 `engine_url` · `allowed_stores` · (선택) `engine_token` | `search_additional_document` | DidimRAG 엔진(랩 `didimrag-engine.didimrag.svc:48082`) |

원본: agent-builder `mcp-server` 각 컨테이너. 도구 이름은 원본과 같다(기존 agent 지시문 재사용). 원본의 `shared/`(세션·DB·정규화)는 플랫폼 기능이 대신하거나 각 번들 `lib/`로 흡수했다. `didimrag`는 agent-builder 중계기가 아니라 그 위쪽 **원본 MCP 래퍼 jar**(소스 없음)를 같은 계약으로 다시 만든 것이다 — [`didimrag/README.md`](didimrag/README.md).
