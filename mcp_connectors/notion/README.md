# notion — Notion MCP 번들

agent-builder `mcp-server`의 notion 서버(OpenAPI→MCP 프록시)를 Aura MCP 번들로 옮긴 것. **도구 이름(`API-<operationId>`)과 입력 스키마를 그대로** 두어서 기존 agent 지시문을 다시 쓸 수 있다.

| | agent-builder | Aura 번들 |
|--|--|--|
| 실행 | 전용 Express 컨테이너(세션별 프록시) | 공유 `aura-mcp-invoke(-rpc)` Function · entrypoint `main:factory` |
| 자격 증명 | agent-builder PG `mcp_info_inst.inst_mcp_config.notion_api_key` | 번들 입력 항목 `notion_api_key`(사용자 개인 시크릿) |
| 도구 정의 | 실행할 때마다 `notion-openapi.json`(1800줄)을 파싱 | 미리 생성한 표 [`lib/tools.js`](lib/tools.js) |
| Notion 호출 | `openapi-client-axios` + MCP SDK | `fetch` 범용 실행기 [`lib/notion-api.js`](lib/notion-api.js) (deps 없음) |
| `Notion-Version` | env `NOTION_VERSION` · 기본 `2022-06-28` | 입력 항목 `notion_version`(관리자) · 기본 `2022-06-28` |

## 도구 (19)

| 이름 | 요청 |
|------|------|
| `API-get-user` · `API-get-users` · `API-get-self` | `GET /v1/users/{user_id}` · `/v1/users` · `/v1/users/me` |
| `API-post-search` | `POST /v1/search` |
| `API-post-database-query` | `POST /v1/databases/{database_id}/query` |
| `API-create-a-database` · `API-update-a-database` · `API-retrieve-a-database` | `POST /v1/databases` · `PATCH`/`GET /v1/databases/{database_id}` |
| `API-post-page` · `API-patch-page` · `API-retrieve-a-page` | `POST /v1/pages` · `PATCH`/`GET /v1/pages/{page_id}` |
| `API-retrieve-a-page-property` | `GET /v1/pages/{page_id}/properties/{property_id}` |
| `API-get-block-children` · `API-patch-block-children` | `GET`/`PATCH /v1/blocks/{block_id}/children` |
| `API-retrieve-a-block` · `API-update-a-block` · `API-delete-a-block` | `GET`/`PATCH`/`DELETE /v1/blocks/{block_id}` |
| `API-retrieve-a-comment` · `API-create-a-comment` | `GET`/`POST /v1/comments` |

인자 분배는 원본과 같다. path 파라미터는 URL에 넣고(`encodeURIComponent`), query 파라미터는 쿼리스트링에 넣는다(배열은 `?k=a&k=b`로 반복). 선언된 body 속성은 JSON body로 보낸다. 선언되지 않은 인자는 보내지 않는다. 결과는 Notion JSON에 `ok`·`tool`을 붙인 것이다. 이때 `request_id`와 빈 자리표시자(`page_or_database: {}` 등)는 뺀다.

### 원본과 다른 점 (버그 수정)

- **`required` 복원**: 원본 tools/list는 모든 도구에 `required: []`를 보냈다. 이 번들은 스펙의 필수 항목(`page_id`, `children` 등)을 그대로 노출한다.
- **dangling `$ref`/`$defs` 없음**: 스키마를 인라인으로 생성한다. 원본 tools/list는 `$defs`를 떨어뜨렸다(이 스펙에서는 비어 있음).
- **`API-update-a-block`의 `type`**: 원본은 `{ "type": {...} }`를 그대로 보내서 Notion이 거부했다. 이 번들은 `{ type: { to_do: {...} } }`와 `{ type: "to_do", to_do: {...} }`를 둘 다 `{ to_do: {...} }`로 펼친다.
- **삭제 플래그 기본값 제거**: 스펙의 `archived: { default: true }`(update-a-block)가 있으면 모델이 기본값을 그대로 채워 블록을 지울 수 있다. 그래서 `archived`·`in_trash`의 `default`는 노출하지 않는다. 실행기도 기본값을 채우지 않는다.
- **인자 정리**: JSON 문자열로 온 객체·배열 body 인자(`"[{...}]"`)는 파싱한다. 숫자·불리언 문자열(`"10"`, `"true"`)은 스키마 타입에 맞춰 바꾼다.
- **Notion URL을 ID로**: `*_id` path 인자에 Notion 링크가 오면 32자리 ID를 뽑아서 쓴다.
- **파일 업로드 없음**: 원본 19개 operation에 업로드가 없다. 로컬 파일 경로를 읽는 원본 코드 경로도 옮기지 않았다(번들은 fs를 쓰지 않음).
- 키 검증 엔드포인트(`/v1/api/mcp/validate/notion`)·세션·메트릭은 Aura 플랫폼 몫이라 옮기지 않았다. 키 형식 검사는 입력 항목의 `validate.pattern`으로 한다.

## 입력 항목 ([`config.schema.json`](config.schema.json))

| 항목 | 종류 | 누가 채우나 |
|------|------|-------------|
| `notion_api_key` | 시크릿 · 필수 · `^(secret_\|ntn_)` | **사용자** 개인 시크릿 → 바인딩 (관리자 공통 Secret도 가능) |
| `notion_version` | 일반 · 관리자만 | 기본 `2022-06-28` |

토큰은 이렇게 발급한다.
1. [notion.so/my-integrations](https://www.notion.so/my-integrations)에서 **내부(Internal) 통합**을 만든다. 기능에서 콘텐츠 읽기·업데이트·삽입과 댓글 권한을 필요한 만큼 켠다.
2. 시크릿(`ntn_…`)을 복사해서 Chat 프로필 → 시크릿 관리에 등록한다.
3. **페이지 공유**: 통합은 공유받은 페이지만 볼 수 있다. 사용할 페이지·데이터베이스마다 `…` → **연결(Connections) → 통합 추가**를 한다(하위 페이지는 상속). 공유하지 않으면 `upstream_error { status: 404, code: "object_not_found" }`가 난다.

## 로컬

```bash
node main.selftest.js
```

deps가 없다(Node ≥ 22 `fetch`). 업로드 zip은 `tools/`를 빼고 만든다.

```bash
cd mcp_connectors/notion && rm -f /tmp/notion.zip && zip -r /tmp/notion.zip main.js lib config.schema.json config.defaults.json
```

### 도구 표 다시 만들기

[`tools/gen-tools.js`](tools/gen-tools.js)는 개발용이라 zip에 넣지 않는다. agent-builder `notion/scripts/notion-openapi.json`에서 `lib/tools.js`를 생성한다.

```bash
node tools/gen-tools.js <agent-builder>/notion/scripts/notion-openapi.json > lib/tools.js && node main.selftest.js
```

생성된 `lib/tools.js`는 손으로 고치지 않는다. 스펙이 산문으로만 적은 제약(예: `API-post-search`의 `filter`는 정확히 `{"property":"object","value":"page"|"database"}`)은 [`lib/schema-overrides.js`](lib/schema-overrides.js)에서 `required`·`enum`·`additionalProperties:false`로 덧씌운다 — 로드 시 적용되므로 표를 다시 만들어도 유지된다. 모델이 `{"object":"page"}`처럼 형태를 지어내 Notion 400이 나던 문제의 대책.

## 등록 (Admin)

1. **Bundles**: Kind=`mcp` · Runtime=`nodejs` · Name=`notion` · Version=`1` · Entrypoint=`main:factory` · 위 zip을 지정한다. 입력 항목과 기본값은 zip의 `config.schema.json`·`config.defaults.json`이 미리 채운다. 그다음 Upload → Activate.
2. **사용자**: Chat 프로필 → 시크릿 관리에 토큰을 등록한다. 빌더에서 notion을 고를 때 `notion_api_key`에 연결한다.
3. **Egress**: `api.notion.com`.
4. **Agent**: `cfg.tools`에 [`register.example.json`](register.example.json)의 `agent_tools_fragment`(필요한 도구만)를 넣는다.

오류 코드는 `secrets_unresolved { missing }` · `unknown_tool` · `<param>_required`(예: `page_id_required`) · `upstream_error { status, code, message }`(Notion 오류 JSON) 또는 `{ status: 0, reason: "network_error" }`이다. 토큰 값은 오류나 결과에 넣지 않는다.
