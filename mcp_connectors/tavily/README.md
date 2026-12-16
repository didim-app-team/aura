# tavily — Tavily 웹 검색 MCP 번들

agent-builder `mcp-server`의 tavily 서버를 Aura MCP 번들로 옮긴 것. **도구 이름(하이픈 포함)·입력 필드·enum은 그대로** 두어 기존 agent 지시문을 재사용할 수 있다.

| | agent-builder | Aura 번들 |
|--|--|--|
| 실행 | 전용 Express 컨테이너 (`:21001`) | 공유 `aura-mcp-invoke(-rpc)` Function · entrypoint `main:factory` |
| 자격 증명 | agent-builder PG `mcp_info_inst.inst_mcp_config` (`tavily` 또는 `tavily_api_key` 키, 또는 평문 문자열) | 번들 입력 항목 `tavily_api_key` (시크릿 — 관리자 공통 키 + 사용자 개인 키로 덮어쓰기) |
| 인증 | `Authorization: Bearer <key>` | 동일 (본문 `api_key` 미사용) |
| 인자 전달 | LLM 인자를 Tavily에 그대로 전달 | 허용 필드만 · 빈 문자열/빈 배열 제거 · enum/숫자 사전 검증 |
| 결과 | 사람이 읽는 텍스트 | compact JSON `{ ok, tool, ... }` · `raw_content` 길이 제한 |
| 키 검증 라우트 | `POST /v1/api/mcp/validate/tavily` (`/usage` 호출) | **이식 안 함** — MCP 도구가 아닌 agent-builder 관리 엔드포인트. 잘못된 키는 도구 호출 시 `upstream_error` 401 |

## 도구

| 이름 | 필수 | 선택 | 결과 |
|------|------|------|------|
| `tavily-search` | `query` | `search_depth` · `topic` · `days` · `time_range` · `start_date` · `end_date` · `max_results`(1~20) · `include_answer` · `include_images` · `include_image_descriptions` · `include_raw_content` · `include_domains` · `exclude_domains` · `country` · `include_favicon` | `answer`(요청 시) · `results[{title,url,content,score,published_date?,raw_content?}]` · `images[{url,description?}]` |
| `tavily-extract` | `urls` (문자열 하나도 허용) | `extract_depth` · `include_images` · `format` · `include_favicon` | `results[{url,raw_content,images?}]` · `failed_results` |
| `tavily-crawl` | `url` | `max_depth` · `max_breadth` · `limit` · `instructions` · `select_paths` · `select_domains` · `allow_external` · `categories` · `extract_depth` · `format` · `include_favicon` | `base_url` · `results[{url,raw_content}]` (페이지당 ≤1000자) |
| `tavily-map` | `url` | `max_depth` · `max_breadth` · `limit` · `instructions` · `select_paths` · `select_domains` · `allow_external` · `categories` | `base_url` · `urls[]` |

`tavily-search` 정규화(원본 규칙 유지): `country`가 있으면 `topic=general` · `days`는 `topic=news`일 때만, `start_date`/`end_date`와 동시에 주면 버림 · 날짜는 `YYYY-MM-DD`로 자르고 해석 불가면 버림 · `start_date`가 미래면 두 날짜 모두 버림 · `start_date == end_date`면 시작을 하루 앞당김.

## 입력 항목 ([`config.schema.json`](config.schema.json))

| 항목 | 종류 | 누가 채우나 |
|------|------|-------------|
| `tavily_api_key` | 시크릿 (`^tvly-`) | 관리자 공통 Secret `aura-mcp-secrets/<name>#tavily_api_key` · **사용자**가 개인 시크릿으로 덮어쓰기 가능 |
| `search_depth` | 일반 (`basic`\|`advanced`) | 관리자 · 기본 `basic` |
| `max_results` | 일반 (1~20) | 관리자 · 기본 `10` |
| `extract_depth` | 일반 (`basic`\|`advanced`) | 관리자 · 기본 `basic` |
| `max_content_chars` | 일반 (200~100000) | 관리자 · 기본 `3000` |

도구 인자가 우선하고, 없으면 위 관리자 기본값을 쓴다. 관리자 값이 잘못되면 내장 기본값으로 대체한다.

## 로컬

```bash
node main.selftest.js
```

deps 없음(Node ≥ 22 `fetch`). 업로드 zip:

```bash
cd mcp_connectors/tavily && rm -f /tmp/tavily.zip && zip -r /tmp/tavily.zip main.js lib config.schema.json config.defaults.json
```

## 등록 (Admin)

1. **Secret** — (조직 공통 키를 쓸 때) 관리자 공통 Secret에 `tavily_api_key` 키 등록(예: `tavily`).
2. **Bundles** — Kind=`mcp` · Runtime=`nodejs` · Name=`tavily` · Version=`1` · Entrypoint=`main:factory` · 위 zip. 입력 항목/기본값은 zip의 `config.schema.json`·`config.defaults.json`이 미리 채운다. `tavily_api_key`에 Secret 키 연결(선택) → Upload → Activate.
3. **사용자** — 본인 키를 쓰려면 Chat 프로필 → 시크릿 관리에 등록 → 빌더에서 tavily 선택 시 `tavily_api_key`에 연결. 관리자 키가 없으면 필수.
4. **Egress** — `api.tavily.com`.
5. **Agent** — `cfg.tools`에 [`register.example.json`](register.example.json) `agent_tools_fragment`.

오류 코드: `secrets_unresolved { missing }` · `upstream_error { status, message }`(401=`Invalid API key` · 429=`Usage limit exceeded` · 네트워크 실패=`status 0`) · `query_required` · `urls_required` · `url_required` · `invalid_argument { field, allowed? | message }` · `unknown_tool`. 키 값은 오류·결과에 넣지 않는다(업스트림 메시지에 섞여도 `[redacted]`).
