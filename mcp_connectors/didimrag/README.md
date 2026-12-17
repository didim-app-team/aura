# didimrag — DidimRAG 문서 검색 MCP 번들

DidimRAG 엔진(벡터 저장소 RAG)에서 문서를 찾아 오는 Aura MCP 번들. 원본은 소스 없이 받은 **MCP 래퍼 jar**(Spring AI MCP · SSE `:8081/sse`)이고, 이 번들은 같은 계약을 다시 만든 것이다. **도구 이름 `search_additional_document`와 필수 인자 `keywords`는 원본과 같다.** 그래서 기존 agent 지시문을 그대로 쓸 수 있다.

원본 jar 분석과 배포 기록: NPU-deploy `didim-rag/deploy/mcp-wrapper/README.md`.

| | 원본 jar | Aura 번들 |
|--|--|--|
| 실행 | 전용 Deployment(jar + nginx 사이드카) · MCP SSE 세션 | 공유 `aura-mcp-invoke(-rpc)` Function · entrypoint `main:factory` · 요청-응답 |
| 엔진 호출 | `POST <engine>/retrieve` | 동일 · 본문 동일(`messages` · `search_store` · `full_text` · `rerank` · `top_k`) |
| 저장소 선택 | 연결 헤더 `vectorStoreList`(agent-builder가 에이전트마다 보냄) · 안 고르면 `[]` → 0건 | 관리자 허용 목록 `allowed_stores`를 도구 인자 `stores` enum으로 노출 · 모델이 고름 · **생략하면 허용 목록 전체** |
| 인증 | `/sse`의 `Authorization` 헤더 전체 비교 | 플랫폼 ACL(MCP grant)이 대신함 · 엔진 쪽 토큰은 선택 시크릿 `engine_token` |
| `Upgrade: h2c` 422 | nginx 사이드카로 헤더 제거 | 해당 없음(Node `fetch`는 h2c를 보내지 않음) |
| SSE ping 없음 → 5분 뒤 첫 호출 60초 지연 | 알려진 문제 | 해당 없음(SSE 세션 없음) |
| jar 재시작 시 중계기·adk-server 재시작 | 필요 | 해당 없음 |
| 결과 | `formatted_content` 문자열 · 없으면 `no document found` | compact JSON `{ ok, tool, keywords, stores, count, formatted_content, sources[] }` · 없으면 `count: 0, message: "no document found"` |

에이전트마다 저장소를 다르게 쓰려면 agent 지시문에 저장소를 적는다(예: "교육 자료 저장소에서 찾아라"). Aura 계약상 에이전트에는 값을 두지 않는다([bundle-inputs-user-secrets.md](../../deploy/docs/bundle-inputs-user-secrets.md) §0).

## 도구

| 이름 | 필수 | 선택 | 결과 |
|------|------|------|------|
| `search_additional_document` | `keywords` (≤2000자) | `stores` (허용 목록 안의 이름 배열 · 생략/빈 배열=전체) | `formatted_content`(엔진이 만든 `<RAG검색결과>` 본문 · `max_content_chars`에서 자름) · `sources[{data_nm, content_seq, similarity}]` |

`allowed_stores`가 비어 있으면 `stores` 인자 없이 노출되고, 호출하면 `config_missing`이 난다.

## 입력 항목 ([`config.schema.json`](config.schema.json))

| 항목 | 종류 | 누가 채우나 |
|------|------|-------------|
| `engine_url` | 일반 (url · 필수) | 관리자 · 잠김. 엔진 루트(예: 랩 `http://didimrag-engine.didimrag.svc.cluster.local:48082`) |
| `engine_token` | 시크릿 (선택) | 관리자 공통 Secret · 엔진 앞에 인증 프록시가 있을 때만 |
| `allowed_stores` | 일반 (여러 줄 · 필수) | 관리자 · 잠김. 한 줄에 `저장소이름: 설명` (`tb_vct_store_mst.store_nm`). 이름 규칙 `^[A-Za-z_][A-Za-z0-9_]*$`(엔진과 같음)에 어긋난 줄·`#` 줄은 무시 |
| `top_k` | 일반 (1~50) | 관리자 · 기본 `10` |
| `rerank` | 일반 (boolean) | 관리자 · 기본 `false` |
| `full_text` | 일반 (boolean) | 관리자 · 기본 `true` |
| `max_content_chars` | 일반 (500~100000) | 관리자 · 기본 `8000` |

관리자 값이 범위를 벗어나면 내장 기본값으로 대체한다. 사용자 입력 항목은 없다(`user_editable` 전부 꺼짐).

## 엔진 요구 사항

- 엔진 이미지에 `POST /retrieve` 패치가 들어 있어야 한다(NPU-deploy `didim-rag/deploy/engine/patch_retrieve.py`). Python 엔진은 이 경로를 지웠고, 원본 jar 때문에 되살렸다.
- 엔진은 없는 저장소 이름에 `200 { result: {} }`를 준다. 번들은 이것을 `no document found`로 처리한다. 저장소 이름을 잘못 적으면 0건이 나므로, 등록할 때 `tb_vct_store_mst`와 대조한다.

## 로컬

```bash
node main.selftest.js
```

deps 없음(Node ≥ 22 `fetch`). 업로드 zip:

```bash
cd mcp_connectors/didimrag && rm -f /tmp/didimrag.zip && zip -r /tmp/didimrag.zip main.js lib config.schema.json config.defaults.json
```

## 등록 (Admin)

1. **Bundles** — Kind=`mcp` · Runtime=`nodejs` · Name=`didimrag` · Version=`1` · Entrypoint=`main:factory` · 위 zip. `engine_url` · `allowed_stores`에 관리자 값 입력(필수 · 없으면 활성화 거부 `inputs_admin_value_missing`) → Upload → Activate.
2. **Egress** — 엔진 호스트(랩: `didimrag-engine.didimrag.svc.cluster.local:48082`).
3. **Agent** — `cfg.tools`에 [`register.example.json`](register.example.json) `agent_tools_fragment`.

오류 코드: `config_missing { missing: [engine_url | allowed_stores] }` · `invalid_args { field, message }`(`keywords` 없음·너무 김 · `stores` 형식 · `store not allowed: <이름>`) · `upstream_error { status, message }`(401=`Unauthorized` · 엔진 `success:false` · FastAPI `detail` · 네트워크 실패=`status 0 network_error` · 60초 초과=`timeout`) · `unknown_tool`. 토큰 값은 오류·결과에 넣지 않는다(`[redacted]`).
