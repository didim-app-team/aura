# Tenant bundle scaffold (nodejs / python)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #11 · §7 · Admin: [`admin-ui.md`](admin-ui.md).  
멀티파일: [`tenant-bundle-multifile.md`](tenant-bundle-multifile.md).  
로더: [`services/object-store/bundle-zip.js`](../../services/object-store/bundle-zip.js).

**이 문서 범위:** 테넌트 agent/MCP **소스 번들** 로컬 개발 → zip 업로드 → (보조) 다운로드.  
**허용 패키지:** [`scaffolds/ALLOWED_PACKAGES.md`](../../scaffolds/ALLOWED_PACKAGES.md) (핀 SoT=`services/*/package.json`·`requirements.txt`).  
**Non-goals:** 테넌트 zip 안 `npm install` 결과를 Garage에 올리기 · custom image · OIDC.

---

## 주 경로 (만들 것)

1. Admin → Bundles **Download scaffold (.zip)** — 폴더 전체(`main` · `lib/` · 테스트 · **`package.json`/`requirements.txt`**).
2. 압축 해제 후 `npm install` / `pip install -r requirements.txt` (로컬만).
3. 소스 추가·수정 · 상대 `require`/`import` · scaffold 테스트.
4. Agent 기본 Entrypoint=`aura:createAgent`(플랫폼 LLM · **zip 없음** · 플랫폼 cfg: `system_prompt`/`model`/`tools`…). `main:factory`면 zip 업로드 · Config는 zip 루트 **`config.defaults.json`**(개발자 SoT). MCP는 `main:factory` + 같은 파일 · 선택 **`config.schema.json`**(입력 항목 시드 — [`bundle-inputs-user-secrets.md`](bundle-inputs-user-secrets.md) §1.3).
5. Activate (객체 전체 sha256).

단일 `.js`/`.py` 업로드는 **하위호환**. 제품 권장은 **멀티파일 zip**.

플랫폼 Function archive(`build-*-archive.sh`)와 **혼동 금지**.

## 보조 경로 (받을 것)

1. Sources **Download** → 등록된 객체(보통 zip)  
2. 수정 → **새 version** 업로드  
3. custom → 다운로드 대상 아님

## scaffold 목록

| 경로 | kind | runtime | Admin 기본 entrypoint | zip factory (옵션) | 샘플 |
|------|------|---------|------------------------|-------------------|------|
| `scaffolds/agent-nodejs/` | agent | nodejs | `aura:createAgent` | `main:factory` | **동일 research agent** · tools=`naver_search`+`weather` |
| `scaffolds/agent-python/` | agent | python | `aura:createAgent` | `main:factory` | **동일 research agent** · tools=`naver_search`+`weather` |
| `scaffolds/mcp-nodejs/` | mcp | nodejs | `main:factory` | `main:factory` | **Naver Search** (`naver_search`, 시크릿) |
| `scaffolds/mcp-python/` | mcp | python | `main:factory` | `main:factory` | **Open-Meteo** (`weather`, 키 없음) |

### Agent 샘플 (nodejs ≡ python)

두 런타임 agent는 **같은 `cfg.tools` / system prompt** 다. MCP 바이트는 agent zip에 넣지 않는다 — `runTurn`이 `mcpTool`(플랫폼) 또는 로컬 `_mcp_tool` mock으로 `naver-search`·`weather` 서버를 호출한다.

### MCP 샘플 (이원화)

echo만으로는 tool schema·외부 HTTPS·에러 경로를 배우기 어렵다. **두 슬롯이 다른 축**을 보여 준다.

| | mcp-nodejs | mcp-python |
|--|------------|------------|
| tool | `naver_search` | `weather` |
| API | `naverapihub.apigw.ntruss.com` Search | `api.open-meteo.com` forecast |
| 시크릿 | `{ client_id, client_secret }` / `NAVER_*` env · 입력 항목(secret)=공통 Secret 키 또는 사용자 시크릿 | 없음 (`secrets` 자리만) |
| `config.schema.json` | `client_id`·`client_secret`(secret) · `service` · `display` | `forecast_days` · `timezone` (일반 항목) |
| HTTP 클라이언트 | `fetch` | **stdlib `urllib`** (`httpx` **미도입** — 공유 Function 핀 확대 보류) |
| Egress 등록 | `naverapihub.apigw.ntruss.com` | `api.open-meteo.com` |
| 오프라인 테스트 | mock `fetchImpl` | mock `fetch_impl` |

공통 제약: Egress deny-default · 비root · zip에 deps 금지 · **`mcp_invoke` PG 금지** · [`mcp-bundle-isolation.md`](mcp-bundle-isolation.md) · [`egress-block-verify.md`](egress-block-verify.md).  
온디맨드 메모리 드릴은 scaffold 범위 밖(ARCHITECTURE §6.3 · ROADMAP 미결정).

---

## Admin UI 등록

**슬롯별 따라 하기 SoT = 각 `scaffolds/*/README.md`** (Download zip 안에 README 포함).  
이 절은 인덱스만 — 절차·폼 값·Overlay·Egress는 README에 중복하지 않고 README를 연다.

| 슬롯 | README |
|------|--------|
| mcp-nodejs | [`scaffolds/mcp-nodejs/README.md`](../../scaffolds/mcp-nodejs/README.md) |
| mcp-python | [`scaffolds/mcp-python/README.md`](../../scaffolds/mcp-python/README.md) |
| agent-nodejs | [`scaffolds/agent-nodejs/README.md`](../../scaffolds/agent-nodejs/README.md) |
| agent-python | [`scaffolds/agent-python/README.md`](../../scaffolds/agent-python/README.md) |

권장 등록 순서(라이브 tool 경로): `naver-search`(+시크릿 입력 항목) → `weather` → `research-agent`(nodejs) · `research-agent-py`(python).  
랩·Admin 기본 research-agent는 **`aura:createAgent`**(플랫폼 cfg · A2UI · 무업로드).  
`main:factory`는 커스텀 `runTurn` + zip **`config.defaults.json`** → Bundles Config 시드(플랫폼 createAgent cfg와 **별 SoT**).

## Commands (로컬 factory)

모노레포 기여자(루트 workspaces + 공유 `.venv`):

```bash
npm install
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
npm test -w aura-scaffold-agent-nodejs
npm test -w aura-scaffold-mcp-nodejs
.venv/bin/python -m pytest -q scaffolds/agent-python
node services/object-store/bundle-zip.selftest.js
```

테넌트 zip 단독(압축 해제 폴더):

```bash
cd scaffolds/agent-nodejs && npm install && npm test
cd scaffolds/mcp-nodejs && npm install && npm test
python3 -m venv scaffolds/agent-python/.venv
scaffolds/agent-python/.venv/bin/pip install -r scaffolds/agent-python/requirements.txt
scaffolds/agent-python/.venv/bin/python -m pytest -q scaffolds/agent-python
```

Admin UI 정적 미러:

```bash
cd services/admin-ui && npm run sync:scaffolds
```

lab 일괄 등록 (control-admin API · in-cluster DNS):

```bash
bash deploy/scripts/build-admin-images.sh
kubectl -n aura rollout restart deploy/aura-control-admin
bash deploy/scripts/register-scaffold-bundles.sh
# 이미 등록된 버전은 다시 올리지 않는다. scaffold 내용이 바뀌었으면 실패하므로 새 버전으로 등록한다:
#   SCAFFOLD_VERSION=<새 버전> bash deploy/scripts/register-scaffold-bundles.sh
# 스모크도 같은 SCAFFOLD_VERSION을 주면 그 버전을 쓴다. 안 주면 랩 버전(research-agent@3-nodejs · weather@2)을 쓰므로
# 새로 등록한 클러스터에서는 SCAFFOLD_VERSION=1을 준다.
# tenant default=11111111-1111-4111-8111-111111111111
# mcp: naver-search@1 · weather@1 · agent: research-agent@1-nodejs · research-agent-py@1 → active
```
