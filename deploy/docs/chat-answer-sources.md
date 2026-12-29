# Chat 답변 출처 (answer sources)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #10 · #13 · #17 · #18 · #19 · §3.5.  
관련: [`chat-ui.md`](chat-ui.md) · [`chat-history-memory.md`](chat-history-memory.md) · [`agent-inject-contract.md`](agent-inject-contract.md) · [`chat-identity-acl.md`](chat-identity-acl.md).  
구현: `services/agent-invoke/nodejs/answer-sources.js` = `python/answer_sources.py` (공용 케이스 `services/agent-invoke/testdata/answer_sources.json`) · `services/chat-ui/src/lib/answer-sources.ts`.

**이 문서 범위:** 한 턴에 도구가 실제로 돌려준 자료로 `agent_invoke`가 출처 목록을 만들고, Chat이 본문의 인용 표시와 연결해 보여 주는 규칙. 런타임 기능이라 이미 게시된 `aura:createAgent`에도 재게시 없이 적용된다.  
**Non-goals:** 인용 내용의 사실 검증 · 메타데이터를 채우기 위한 원문 수집 · 문서 단위 ACL · 내부 원문 뷰어 · 저장된 대화의 권한 재검사 · 과거 답변 소급 · 커스텀 번들·A2A·서브에이전트 · A2UI `Citation` 연결 · 보고서 내보내기.

---

## 수집

루트 createAgent 턴이 `cfg.tools`로 바인딩한 도구의 결과만 읽는다. 4000자로 자르는 `TOOL_CALL_RESULT`가 아니라 **자르기 전** MCP 응답(`mcp.tool.done.result` 또는 봉투 없는 결과)을 쓴다. 모델이 답을 끝낸 뒤 `input.tool`로 실행한 호출과 레거시 `mcp_tool`은 넣지 않는다.

서버 이름은 등록자가 정하므로 **도구 이름**으로 고른다. 결과에 `ok: true`와 같은 이름의 `tool`이 있어야 한다. 커넥터는 바꾸지 않고 현재 출력 형태를 읽는다(§1 #19).

| 도구 | `kind` | 항목 | `title` | `url` | `published_at` |
|------|--------|------|---------|-------|----------------|
| `tavily-search` | `web` | `results[]` | `title` | `url` | `published_date` |
| `tavily-extract` · `tavily-crawl` | `web` | `results[]` (`failed_results` 제외) | — | `url` | — |
| `naver_search` (`image`·`adult`·`errata` 서비스 제외) | `web` | `items[]` | `title` | `link` | `pubDate` |
| `search_additional_document` ([`didimrag`](../../mcp_connectors/didimrag/README.md)) | `internal` | `sources[]` | `data_nm` | — | — |
| `gdrive_search_files` | `internal` | `files[]` | `name` | `link` \| `webViewLink` | — |
| `gdrive_read_file` | `internal` | `file` (본문을 받은 경우만) | `name` | — | — |

- `publisher`는 지금 지원하는 어느 도구도 주지 않아 항상 `null`이다. 도메인·소유자·수정일(`modified_time`)·생성일로 채우지 않는다.
- 날짜는 `YYYY-MM-DD…`와 RFC 2822(`Mon, 02 Mar 2026 …`)만 받아 적힌 날짜 그대로 `YYYY-MM-DD`로 만든다. 그 밖은 `null`.
- 같은 자료는 한 항목이다. 웹은 URL(스킴·호스트 소문자, `#조각`과 끝 `/` 무시), RAG는 문서명, Drive는 파일 id로 묶고 폴더는 뺀다. 먼저 온 값을 두고 빈 필드만 채운다.
- 번호 `n`은 수집 순서로 1부터. 턴당 최대 30건, 제목 200자, URL 1000자.
- 제외한 도구: `tavily-map`(본문 없는 URL 목록) · `gdrive_list_files`(최대 1000건 훑기) · Notion(본문을 읽는 `API-get-block-children`에 제목·URL 없음) · Gmail·Calendar·Slack(개인 메일·일정·대화) · 그래프·SQL RAG(문서 단위 출처 없음).

### 내보내지 않는 URL

`http`/`https`가 아니거나, 공백·제어 문자·`\`·`<>"`가 있거나, 사용자 정보(`user@`)가 있거나, 호스트가 IP·점 없는 이름·내부용 접미사(`localhost` `local` `internal` `svc` `lan` `corp` `home` `intranet` `private` `cluster` `arpa` `test` `invalid` `localdomain`)이거나, 쿼리·조각에 자격 증명으로 보이는 파라미터(`token` `secret` `password` `api_key` `signature` `key` `sig` `auth` 등)가 있거나, JWT·`tvly-` 키가 보이면 버린다. 웹 자료는 항목째 빼고 내부 문서는 `url`만 `null`로 둔다. RAG 결과는 문서명만 읽으므로 엔진 주소가 들어올 수 없다.

## 이벤트와 조각

`stream` 턴이 끝나면 `answer.truncated` 다음에 `CUSTOM name=answer.sources`를 한 번 보낸다. Gateway는 pass-through다.

```json
{ "web": "found", "internal": "not_searched",
  "sources": [{ "n": 1, "kind": "web", "title": "…", "publisher": null, "published_at": "2026-03-02", "url": "https://example.com/a" }] }
```

| `web` · `internal` | 뜻 (위가 우선) |
|------|-----|
| `found` | 그 구분의 자료가 한 건 이상 |
| `empty` | 성공했지만 쓸 수 있는 자료가 없음 |
| `failed` | 실패·거부·승인 거절, 읽을 수 없는 결과, 전부 실패한 `tavily-extract` |
| `not_searched` | 호출하지 않음 |

**보내는 조건:** 답변 글이 있고, 다음 중 하나일 때. 그 밖의 일반 대화에는 보내지 않는다.

1. 지원 도구가 바인딩됨, 또는 도구 목록을 받지 못한 서버 이름이 `tavily`·`naver-search`·`didimrag`·`gdrive`
2. 코드 밖의 본문에 참고문헌 제목 줄(참고자료·참고문헌·출처·레퍼런스·References 등)이나 `출처:` 줄, 또는 문장 뒤의 `[1]` 표시가 있음

History 조각은 `{type:"answer-sources", web, internal, sources}`로 같은 값을 담는다. 위 한도로 크기가 묶여 있어 `parts`가 256 KiB를 넘어도 그대로 남긴다. 소유자 범위·숨김·파기는 그 대화 행을 따른다.

## 모델 지시

- 지원 도구가 바인딩되면 시스템 프롬프트에 `[Sources]` 블록을 넣는다: 사실을 말하기 전에 도구로 조회 · 별도 참고문헌 목록을 만들지 않음(기존 지시문보다 우선) · 자료와 URL을 지어내지 않음 · 이전 답변의 자료를 인용하려면 다시 조회.
- 모델에게 주는 도구 결과 끝에 `[Sources]` 번호표와 지시를 붙인다: 근거가 된 문장 뒤에 `[1]`처럼 번호를 붙이고 이 번호만 씀. `TOOL_CALL_RESULT`에는 붙이지 않는다.
- 번호 지시를 도구 결과에만 두는 이유(2026-12-29 · 랩 `aura-default` · 가짜 검색 결과): 시스템 프롬프트에 `[1]` 예시를 두면 도구를 부르지 않은 답에도 번호를 지어냈다(3/3). 옮긴 뒤에는 0/3이고, 도구를 부른 답은 5/5가 맞는 번호를 붙였다.
- 같은 조건에서 모델에 보내는 이전 assistant 이력의 번호 표시는 지운다. 이전 턴의 출처는 넘겨받지 않으며, 클라이언트가 보낸 이력의 URL을 출처로 쓰지 않는다.

## 화면

출처 조각이 있는 답변에만 적용한다. 조각이 없는 과거 답변과 스트리밍 중인 답변은 예전과 같다.

- **연결:** 마크다운 AST의 일반 텍스트에서 `[1]`·`[1][2]`·`[1, 2]`를 찾는다. 코드 블록·인라인 코드·링크 안, 영숫자 바로 뒤(`arr[1]`)는 제외한다. 목록에 있는 번호만 버튼이 되고, 누르면 **같은 답변**의 항목으로 스크롤·포커스한다.
- **인용한 자료:** 본문에 번호가 있거나 같은 URL의 링크가 있는 항목. 나머지는 «조회했지만 인용 표시가 없는 자료»로 나눈다.
- **항목:** 번호 · 구분 · 제목 · 발행기관 · 발행일. 없는 값은 «확인되지 않음». 웹 자료는 «도메인»을 별도 항목으로 보여 준다. 링크는 새 탭(`rel="noopener noreferrer"`), 없으면 «원문 링크 없음».
- **상태:** `not_searched`=«외부 출처 미조회» · `empty`=«외부 출처 조회 결과 없음» · `failed`=«외부 출처 조회 실패». 내부 문서는 `empty`·`failed`일 때만 알린다. 같은 대화의 앞선 답변에 출처가 있고 이번에 조회하지 않았으면 앞선 출처는 그 답변에 있다고 안내한다.
- **미확인 출처:** 모델이 쓴 글은 지우지 않는다. 목록에 없는 번호는 일반 텍스트로 두고 패널에 알린다. 본문의 참고문헌 절은 모델이 쓴 내용이며 확인된 출처가 아니라고 알린다. 수집 목록에 없는 `http(s)` 링크는 누를 수 없는 글자로 바꾸고 «미확인 링크»를 붙인다.
- **복사:** 답변의 마지막 텍스트 조각을 복사하면 인용한 자료와 조회만 한 자료를 나눠 제목·URL을 덧붙인다. 다음 턴의 대화 이력에는 넣지 않는다.

## 권한과 실패

- 출처는 요청 사용자로 실행된 기존 MCP 경로(MCP grant · 승인 게이트 · `allowed_stores`)의 결과에서만 나온다. 새 조회는 없다.
- 수집기가 만들지 않은 `answer.sources`(커스텀 번들 등)는 핸들러가 버린다. Chat도 URL 스킴을 다시 검사하고 모든 값을 텍스트로 그린다.
- 수집 중 예외가 나면 그 턴의 출처만 포기하고 고정 문구를 로그에 남긴다. 출처 내용은 로그·스팬에 새로 남기지 않는다(번호표는 모델 입력의 일부라 테넌트 `capture_content` opt-in 규칙을 따른다).

## 한계

- 발행기관은 비어 있고, 발행일은 도구가 준 경우에만 있다. 채우려면 별도 수집 방식을 정해야 한다.
- RAG 접근 제어는 MCP grant와 `allowed_stores` 단위다. 본문이 `max_content_chars`에서 잘려도 `sources[]`는 전부 들어온다.
- 번호를 어디에 붙일지는 모델이 정한다. 참고문헌 절 감지는 제목 문구에 의존하고, 본문 중간의 자료명은 가려내지 못한다.
- 같은 도구 이름과 결과 형태를 쓰는 다른 MCP 번들도 출처로 읽힌다. 그 번들은 이미 같은 답변에 도구 결과를 넣고 있다.
- 기존 도구 카드의 원본 결과는 이 문서의 URL 필터를 거치지 않는다.
- 서브에이전트가 조회한 자료는 빠지므로 부모 답변이 미조회로 보일 수 있다.

## Commands

```bash
node services/agent-invoke/nodejs/answer-sources.selftest.js
(cd services/agent-invoke/python && ../../../.venv/bin/pytest test_answer_sources.py -q)
(cd services/chat-ui && npx vitest run src/lib/answer-sources.test.ts)
```
