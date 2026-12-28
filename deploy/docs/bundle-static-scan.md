# 번들 정적 분석

격리 정책 정본: [`mcp-bundle-isolation.md`](mcp-bundle-isolation.md) §3 · 외부 주소: [`egress-registration.md`](egress-registration.md).
코드: `services/control/bundle-scan*.js` · 화면: Admin → Sources의 **scan** 열 · DDL: [`control_bundle_scans.sql`](../sql/control_bundle_scans.sql).

**상태 (2026-12-23): 랩 적용 · 경고만.** 어떤 결과도 활성화를 막지 않는다.

control-admin이 agent·MCP 번들(Node·Python · 단일 파일·zip)의 코드를 **실행하지 않고 읽어서** 위험한 부분을 찾는다. 실수와 단순한 악성 코드를 알리는 용도다. 결과가 깨끗해도 안전하다는 뜻은 아니다([한계](#한계)).

## 언제 검사하나

| 때 | 동작 |
|----|------|
| 등록 `POST /v1/sources` | 검사하고 저장 — 활성화 전에 결과를 볼 수 있다 |
| 활성화 `POST /v1/sources/{id}/activate` | 다시 검사 · 검사한 바이트를 그대로 활성화 · 감사 `source.activate`에 규칙별 건수 |
| 직접 `POST /v1/sources/{id}/scan` | 상태와 상관없이 검사 — 이미 활성화된 번들은 이것으로 검사한다(재활성화 없음) · 감사 `source.scan` |

Admin의 **Scan active bundles**는 선택한 테넌트의 활성 번들을 하나씩 검사한다. `runtime=custom`과 플랫폼 entrypoint(`aura:*`)는 번들 파일이 없어 대상이 아니다.

## 규칙

| 규칙 | 찾는 것 | 지금 | 나중 |
|------|---------|------|------|
| `command_exec` | `child_process` · `cluster` · `process.binding`/`dlopen` / `subprocess` · `os.system`·`popen`·`exec*`·`spawn*`·`fork` · `pty` · `ctypes` · `multiprocessing` · asyncio 하위 프로세스 | 경고 | 거부 |
| `dynamic_code` | `eval` · `Function` · `vm` · `worker_threads` · `inspector` · 문자열 `setTimeout` / `eval` · `exec` · `compile` · `pickle`·`marshal` 읽기 | 경고 | 거부 |
| `secret_file_access` | `/secrets` · `/run/secrets` · `/proc/self/environ` 경로 | 경고 | 거부 |
| `hardcoded_secret` | 알려진 형식의 키(AWS·GitHub·Slack·Google·LLM·Tavily·Notion·npm·JWT·개인키·Bearer·URL 비밀번호) · `token`·`secret`·`api_key` 같은 이름에 넣은 무작위 값 | 경고 | 거부 |
| `package_not_allowed` | [`ALLOWED_PACKAGES.md`](../../scaffolds/ALLOWED_PACKAGES.md)와 언어 기본 모듈 밖의 패키지 | 경고 | 경고 |
| `unregistered_host` | 코드에 적힌 외부 주소 중 그 버전의 `egress_hosts`에 없는 것 | 경고 | 경고 |
| `obfuscated` | 이름을 알 수 없는 `require`/`import` · 숨긴 글자(`\x..`) · 500자 이상 인코딩된 값 · 뒤섞은 이름 · 5,000자 넘는 줄 · 실행 파일·압축 파일 | 경고 | 경고 |

- 규칙별 처리는 [`bundle-scan-rules.js`](../../services/control/bundle-scan-rules.js)의 `action`이다. `deny`로 바꾸면 활성화가 `422 bundle_scan_denied`로 거부되고, 끝까지 검사하지 못한 번들도 `422 bundle_scan_incomplete`로 거부된다. 규칙을 바꾸면 `RULES_VERSION`을 올린다. 화면에 «older rules»로 표시된다.
- 허용 패키지 목록은 플랫폼 핀(`services/*/package.json` · `requirements.txt`)과 다르면 테스트가 실패한다.
- 주소는 볼 때마다 등록 목록과 비교하므로, 주소를 등록하면 다시 검사하지 않아도 경고가 사라진다. 클러스터 안 주소와 사설 IP는 표시하지 않는다(NetworkPolicy가 막는다).
- 패키지·주소와 난독화 일부는 entrypoint에서 실제로 불러오는 파일만 본다(테스트 파일 오탐 방지). 따라갈 수 없는 import나 읽지 못한 파일이 있으면 모든 파일을 본다. 나머지 규칙은 항상 모든 파일을 본다.

## 결과

| 상태 | 뜻 |
|------|----|
| `done` | 모든 파일을 읽음 |
| `incomplete` | 일부 파일을 읽지 못함(`skipped`에 파일과 이유) 또는 규칙당 50건을 넘음 |
| `failed` | 검사하지 못함(깨진 zip · 제한 초과 · 파일 없음 등) |

`incomplete`·`failed`는 통과가 아니다. 화면에 빨간색으로 «Partly scanned» · «Could not scan»으로 표시한다.

- 저장: `control_bundle_scans`에 버전마다 마지막 결과 하나(FORCE RLS). 규칙·파일·줄·짧은 설명만 있고 코드 원문은 없다.
- **키 값은 저장·로그·화면 어디에도 남기지 않는다.** 종류와 위치만 남긴다. 파일·패키지 이름에 키가 들어 있으면 `(hidden)`이 된다. 이미 노출된 키이므로 발급처에서 바꾼 뒤 번들 입력 항목으로 옮긴다.
- API(ops만): `GET /v1/bundle-scans`(테넌트 전체 요약) · `GET`/`POST /v1/sources/{id}/scan`. Chat 사용자는 등록·활성화 응답에서 건수만 받는다.

## 서버 보호

별도 스레드에서 한 번에 하나씩 검사한다. 넘으면 그 검사만 실패한다: 10초 · 힙 96 MB · 번들 8 MB · 압축 해제 16 MB · 파일 1,000개 · 파일당 1 MB(토큰 40만 개) · 대기 4건. 스레드에는 환경변수를 넘기지 않는다. zip은 실행기와 같은 코드(`bundle-zip.js`)로 읽는다.

## 저장소 번들 결과 (2026-12-23)

`mcp_connectors` 7개와 `scaffolds` 4개 전체(테스트·문서 포함)를 검사했다. 11개 모두 `done`.

| 번들 | 결과 | 판단 |
|------|------|------|
| `didimrag` | 없음 | 클러스터 안 주소만 사용 |
| `gcalendar` · `gdrive` · `gmail` · `notion` · `slack` · `tavily` | 없음 | 외부 주소가 모두 `register.example.json`에 있다. 등록하지 않으면 경고 1~2건 |
| `agent-nodejs` · `agent-python` | 없음 | |
| `mcp-nodejs` | `unregistered_host` `naverapihub.apigw.ntruss.com` | 정상 경고 — 등록하면 사라진다 |
| `mcp-python` | `unregistered_host` `api.open-meteo.com` | 정상 경고 — 등록하면 사라진다 |

다듬은 오탐: `slack` 테스트의 `xoxb-lab-token-123`(단어를 이은 가짜 값) → 무작위로 보이는 값만 키로 본다. 설명문 속 URL(`notion`)과 테스트 파일의 주소·패키지는 처음부터 세지 않는다. 이 표는 `bundle-scan.selftest.js`가 매번 확인한다.

## 한계

정적 분석은 우회할 수 있어 다른 격리를 대신하지 않는다. 실제로 막는 것은 권한 축소·NetworkPolicy·egress 프록시다. `runtime=custom` 이미지와 원격 MCP·A2A는 검사할 번들이 없다.

## 배포

1. `apply-control-ddl.sh`로 테이블을 먼저 만든다(`apply-ghcr-pin.sh`·`apply-admin-ui.sh`는 이미지보다 먼저 실행한다). 테이블이 없으면 활성화는 되지만 결과가 저장되지 않고 화면에 오류가 보인다.
2. `aura-control-admin`과 `aura-admin-ui` 이미지를 바꾼다. Function은 바꾸지 않아도 된다.
3. 테넌트마다 Admin → Sources → **Scan active bundles**. 결과를 보고 오탐을 정리한 뒤 `deny`로 바꿀 규칙을 정한다.

## Commands

```bash
node services/control/bundle-scan.selftest.js   # 규칙 · 제한 · 저장소 번들 전체
node services/control/admin-http.selftest.js    # 등록·활성화·API
```
