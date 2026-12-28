# agent · python — research agent (2 MCP tools)

이 zip만으로 로컬 테스트 → Admin 등록할 수 있다.  
**agent-nodejs와 동일 스펙.** 기본 tools = `naver_search` + `weather`. **MCP 구현은 이 zip에 없다.**

## 로컬

테넌트 zip 단독:

```bash
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/python -m pytest -q
```

모노레포 기여자: 루트 `.venv` + `pip install -r requirements.txt` 후 `.venv/bin/python -m pytest -q scaffolds/agent-python`.

업로드 zip: **`.venv` 제외**. zip **루트**에 `main.py` · `lib/` 가 오게 묶는다.  
Admin Bundles 기본 entrypoint=`aura:createAgent`(플랫폼 LLM cfg · **zip 없음**).  
`main:factory`면 zip 업로드 · Config는 루트 **`config.defaults.json`**(이 폴더 SoT · `model` 없음).

## 계약

| | |
|--|--|
| factory | `(cfg, secrets_ref) → { runTurn }` |
| 기본 tools | server `naver-search` / name `naver_search` · server `weather` / name `weather` |
| system | `cfg.system_prompt` (alias `systemPrompt`) |
| 로컬 테스트 | `cfg._mcp_tool` mock 또는 `runTurn({ mcpTool, input })` |

## 제약

| 주제 | 규칙 |
|------|------|
| **MCP 인라인 금지** | Naver/weather MCP 소스를 이 zip에 복사·import 하지 말 것 |
| **시크릿** | 번들 config·Overlay에 plaintext 금지 · 키는 MCP의 시크릿 입력 항목에 둔다 |
| **tools allowlist** | `cfg.tools`에 없는 name → `tool_not_allowed` |
| **PG** | 이 번들에서 `memory_*` SELECT 금지 · recall은 플랫폼 inject |
| **deps** | `.venv`/site-packages 업로드 금지 |

## Admin UI에 등록하기

전제: Admin에서 **Tenant** 선택.

라이브에서 tool이 실제로 돌아가려면 **먼저** MCP 소스 두 개가 `active`여야 한다.

| MCP source name | version | 비고 |
|-----------------|---------|------|
| `naver-search` | `1` | Bundles: kind=`mcp` · runtime=`nodejs` · 그 zip의 README대로 등록 · 시크릿 입력 항목 `client_id`·`client_secret` 연결 · egress `naverapihub.apigw.ntruss.com` |
| `weather` | `1` | Bundles: kind=`mcp` · runtime=`python` · 그 zip의 README대로 등록 · egress `api.open-meteo.com` |

(이 agent zip만 단독 등록해도 pending→active는 된다. tool 호출은 위 MCP+egress+서명 없이는 실패한다.)

### 1) zip 준비

1. Admin → **Bundles** → Kind=`agent` · Runtime=`python` → **Download scaffold (.zip)** (또는 이 폴더).
2. `pytest` 통과.
3. 업로드 zip: 루트=`main.py`+`lib/` · **`.venv` 제외**.

### 2) Bundles 폼

| 필드 | 값 |
|------|-----|
| Kind | `agent` |
| Runtime | `python` |
| Name | `research-agent-py` (nodejs `research-agent`와 별개 번들 — 이름 뒤 `-py`) |
| Version | `1` |
| Entrypoint | **`aura:createAgent`** (기본 · zip 없음) · 또는 `main:factory` |
| Bundle file | createAgent=없음 · `main:factory`=위 zip |

**Config** (키·값 행) — nodejs agent와 **동일**:

| key | value |
|-----|--------|
| `system_prompt` | `You are a scaffold research agent. Use naver_search and weather tools.` |
| `tools` | 아래 JSON **한 줄** |

```json
[{"server":"naver-search","version":"1","name":"naver_search"},{"server":"weather","version":"1","name":"weather"}]
```

- Config에 `runtime` / `function` 키 **금지**.
- **Upload & create pending** → **Activate now**.
- 수정 시 같은 이름의 **새 Version** (`2`, `3`, …). 런타임은 이름으로 나눈다(`research-agent-py` ↔ nodejs `research-agent`).

### 3) Overlays

agent 자체 시크릿이 없으면 생략. Naver 키는 **MCP `naver-search`의 시크릿 입력 항목**에 연결한다.

### 4) 라이브 호출 전

1. 위 두 MCP `active` + egress(`naverapihub.apigw.ntruss.com`, `api.open-meteo.com`).
2. `sig_uri`는 등록할 때 서버가 채운다. 서명이 아니라 등록 표시다([`object-store/DESIGN.md`](../../services/object-store/DESIGN.md)).
3. invoke: agent=`research-agent-py`, version=`1`.
