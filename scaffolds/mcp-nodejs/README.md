# mcp · nodejs — Naver Search

이 zip만으로 로컬 테스트 → Admin 등록 → (선택) agent tools에 연결할 수 있다.

실질 MCP 예: tool `naver_search` → [NAVER API HUB 검색 API](https://api.ncloud-docs.com/docs/naver-api-hub-overview). 네이버 개발자센터(`openapi.naver.com`)에서 받은 옛 키는 쓸 수 없다.

## 로컬

테넌트 zip 단독:

```bash
npm install
npm test
```

모노레포 기여자: 루트 `npm install` 후 `npm test -w aura-scaffold-mcp-nodejs`.

업로드 zip: **`node_modules` 제외**. zip **루트**에 `main.js` · `lib/` 가 오게 묶는다. entrypoint=`main:factory`.

## 계약

| | |
|--|--|
| factory | `(cfg, secrets) → { listTools, runTool }` |
| secrets (로컬/테스트) | `{ client_id, client_secret }` |
| secrets (live 로컬) | env `NAVER_CLIENT_ID` / `NAVER_CLIENT_SECRET` (ref 문자열만 올 때) |
| cfg | `service` 기본 `webkr` · `display` · 테스트만 `fetchImpl`(Admin에 넣지 말 것) |
| 입력 항목 | zip 루트 **`config.schema.json`** — `client_id`·`client_secret`(secret · 사용자 입력 허용) · `service` · `display`. Admin 업로드 시 항목 편집기를 미리 채운다(정본=Admin에 저장한 값) · [`bundle-inputs-user-secrets.md`](../../deploy/docs/bundle-inputs-user-secrets.md) |
| entrypoint | `main:factory` |

## 도구

- **naver_search** — `query`(필수), `service`, `display`, `start`, `sort`
- `service` 예: `news` · `blog` · `kin` · `cafearticle` · `encyc` · `local` · `image` · `webkr`(웹문서). NAVER API HUB의 Application에서 켠 종류만 된다. 꺼져 있으면 `upstream_error` 401과 네이버의 `message`가 돌아온다.

## 제약

| 주제 | 규칙 |
|------|------|
| **시크릿** | 입력 항목 번들: 관리자 공통 값=공통 Secret 키(`secret_refs`) · 사용자=내 시크릿을 개인 오버레이 항목에 연결. Client Id/Secret을 cfg·번들·로그에 넣지 말 것. 값 없으면 `inputs_required`/`secrets_unresolved`. |
| **Egress** | deny-default. Admin 등록 화면의 External addresses에 **`naverapihub.apigw.ntruss.com`**를 적는다([`egress-registration.md`](../../deploy/docs/egress-registration.md)). |
| **격리** | 비root(65532)로 실행. 임시 파일은 `/tmp`에 쓴다. 서명되어도 완화 없음. |
| **번들** | 소스 zip만 · `node_modules` 금지 · 공유 Function deps만 (`nats`). |
| **PG** | `mcp_invoke` **PG 금지**. |
| **프로토콜** | agent↔mcp = NATS RR. 제3자 HTTP는 Function 안에서만. |

## Admin UI에 등록하기

전제: Admin에서 **Tenant** 선택 · Bundles / Sources / Overlays 메뉴 사용 가능.

### 1) zip 준비

1. Admin → **Bundles** → Kind=`mcp` · Runtime=`nodejs` → **Download scaffold (.zip)** (또는 이 폴더).
2. 로컬에서 `npm test` 통과 확인.
3. 업로드용으로 다시 zip: 루트=`main.js`+`lib/` · **`node_modules` 제외**.

### 2) Bundles 폼

| 필드 | 값 |
|------|-----|
| Kind | `mcp` |
| Runtime | `nodejs` |
| Name | `naver-search` |
| Version | `1` |
| Entrypoint | `main:factory` |
| Bundle file | 위 zip |
| Config | zip **`config.defaults.json`** 업로드 시 자동 시드 (`service`/`display`) |

- Config에 `runtime` / `function` 키 **금지**.
- **Upload & create pending** → checksum·bundle_uri 채워짐.
- **Activate now** (또는 Sources에서 Activate) → `active`.
- 수정이 필요하면 기존 행을 고치지 말고 **새 Version**으로 다시 등록.

### 3) 시크릿 입력 항목 (필수)

`config.schema.json`의 `client_id` · `client_secret`이 시크릿 입력 항목이다. 둘 중 한 방법으로 값을 연결한다.

- **관리자 공통 값** — Bundles **Config** 표에서 항목마다 공통 Secret 키를 고른다. 키별 참조가 `secret_refs`에 저장된다. 랩의 기존 Secret은 `k8s:secret/aura-naver-search#client_id` · `k8s:secret/aura-naver-search#client_secret` 형식이다([`deploy/docs/secrets-k8s-ref.md`](../../deploy/docs/secrets-k8s-ref.md)).
- **사용자 값** — Chat 빌더에서 이 MCP를 고르고 내 시크릿을 연결한다. 내 개인 오버레이에 저장되고 공통 값보다 우선한다([`deploy/docs/bundle-inputs-user-secrets.md`](../../deploy/docs/bundle-inputs-user-secrets.md) §9).

Client Id/Secret 평문을 Config 값이나 Overlay 값에 넣지 않는다.

### 4) 라이브 호출 전

1. External addresses에 **`naverapihub.apigw.ntruss.com`** 등록.
2. `sig_uri`는 등록할 때 서버가 채운다. 서명이 아니라 등록 표시다([`object-store/DESIGN.md`](../../services/object-store/DESIGN.md)).
3. agent의 `cfg.tools`에서 이 MCP를 쓰려면 server=`naver-search`, version=`1`, name=`naver_search` 로 가리킨다 (agent zip에는 이 코드를 복사하지 말 것).
