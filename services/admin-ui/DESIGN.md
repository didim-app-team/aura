# Admin UI (ops-only · M6.1 React)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §2 · §6.1.1.  
정본: [`deploy/docs/admin-ui.md`](../../deploy/docs/admin-ui.md).  
MVP 스냅샷: [`deploy/docs/admin-ui-mvp.md`](../../deploy/docs/admin-ui-mvp.md).  
API: [`../control/DESIGN.md`](../control/DESIGN.md) 관리 HTTP · 이미지 `aura/control-admin` (Rust).

**이 문서 범위:** 플랫폼 ops SPA — Tenant picker · Sources · Bundle 등록 · overlays · Evaluations · Audit.  
**Non-goals:** 테넌트 self-serve · Chat UI 기능/탭 · 과금 SPA · OIDC 본구현(Bearer 토큰 입력만) · NATS 클라이언트 · Gateway HTTP · KV 직접 접속.  
(nginx가 `/chat/` static + `/agent/`→Gateway만 합류할 수 있음 — **≠ Admin Chat feature** · [`chat-ui.md`](../../deploy/docs/chat-ui.md))

---

## 경계

| 항목 | 값 |
|------|-----|
| 호출 | `aura-control-admin` HTTP만 (`AURA_CONTROL_ADMIN_URL`) |
| 테넌트 | 헤더 switcher(`display_name`) + `X-Aura-Tenant-Id` · `tenant_meta` upsert/rename · UUID paste |
| Quotas | 조회·리셋만 · `/quotas` |
| 시크릿 | combobox=`GET /v1/secrets` · Create/Rotate write-only=`PUT /v1/secrets/{name}` · 값 재조회 없음 |
| 이미지 | `aura/admin-ui:local` · ops `dist/` + chat-ui `/chat/` + `nginx.conf` 베이크 · dist ConfigMap 금지 |
| Scaffold | SoT=`scaffolds/` · zip 루트 **`config.defaults.json`**(factory Config 시드) · Bundles selector: `aura:createAgent`=플랫폼 cfg 시드·무업로드 · `aura:a2a`(agent)=`a2a_endpoint` 시드·무업로드 · Agent Card 디스커버리 · `aura:streamableHttp`(mcp)=`mcp_endpoint` 시드·무업로드 · `main:factory`=Upload→defaults.json · Config value=pretty JSON textarea |
| Config 표 (입력 항목) | Bundles **Config** 표 하나 (`components/config-fields-editor.tsx` · `lib/config-fields.ts` · 스키마=`lib/bundle-inputs.ts`): 행=키·값 · **Details**=라벨·설명·type·Required·Secret·**Allow user value**·검사 규칙 · 설명/체크 없는 행=일반 `config` · 있는 행=`inputs` 항목(값=관리자 값) · 모든 kind·런타임 · Secret·Allow user value는 mcp×nodejs/python만(그 외 비활성) · 시크릿=공통 Secret 키(`/v1/secrets?scope=shared` · New shared secret=write-only) → `secret_refs` · zip `config.schema.json` 시드 · 잠긴 필수 미기입 경고 · Zod·허용표=`services/control/testdata/inputs-schema.cases.json` 공유 · 입력 항목 번들 Overlay는 `secrets_ref` 숨김 — [`bundle-inputs-user-secrets.md`](../../deploy/docs/bundle-inputs-user-secrets.md) §1.2 · §6.1 |

## 표시 규칙

계약 정본: [`deploy/docs/admin-ui.md`](../../deploy/docs/admin-ui.md) 「표시 규칙」·「UX (Sprint A)」.  
요약: 첫 줄=`kind/name/version`·`display_name` · Overlay=목록+drawer(**New**=source Config 키 시드·빈 value 생략 · `visibility` 선택) · Bundle→Activate · Sources · Quotas · Audit · ConfirmDialog · toast.

Sources: **이름 클릭 = 상세 Drawer** · **Timeline = `⋯` 메뉴 → Drawer**(`md` · 목록 스크롤 위치와 무관하게 현재 화면에 표시). 상세는 `lib/source-detail.ts`가 표시용으로 변환한다. 값은 Config 섹션, 입력 항목 섹션은 선언과 시크릿 참조만 담는다. 캐시를 남기지 않아(`gcTime: 0`) 다시 열면 최신 `egress_hosts`를 읽는다.

Audit 표는 Sources와 같이 `th`/`td` 오른쪽 여백(`[&_td]:pr-4 [&_th]:pr-4`, 마지막 열 제외)으로 열을 구분한다. `at`는 API ISO 원문을 그대로 보여 준다.

---

## 스택

| 관심사 | 선택 |
|--------|------|
| UI | React 19 + TypeScript |
| 빌드 | Vite |
| 스타일 | Tailwind CSS v4 |
| 컴포넌트 | shadcn/ui 스타일 (Radix primitives) |
| 서버 상태 | TanStack Query v5 |
| 클라이언트 상태 | Zustand |
| 폼·검증 | React Hook Form + Zod |
| 라우팅 | React Router v7 |

---

## 디렉터리

| 경로 | 역할 |
|------|------|
| `src/main.tsx` | 진입 |
| `src/app/routes.tsx` | 라우트 |
| `src/features/*` | tenants · sources · bundles · overlays · evaluations · audit |
| `src/components/ui/` | shadcn 스타일 프리미티브 |
| `src/components/confirm-dialog.tsx` | Activate/Retire/Delete confirm (+ optional reason) |
| `src/components/row-menu.tsx` | 표 행의 "⋯" 메뉴 (native popover · 표 스크롤에 잘리지 않음) |
| `src/components/drawer.tsx` | Overlays New/Edit · Sources 상세·Timeline·Scan 슬라이드오버 |
| `src/features/sources/source-detail-drawer.tsx` | Sources 읽기 전용 상세 Drawer |
| `src/components/toast-host.tsx` | 전역 toast |
| `src/lib/{api,schemas,errors}.ts` | fetch · Zod · `formatApiError` |
| `src/stores/{session,toast}.ts` | Bearer·tenant · toast 큐 |
| `ui.selftest.cjs` | 계약·금지사항 정적 게이트 (소스/디자인) |
| `public/aura-logo.jpg` | 헤더·파비콘 마크. Vite `dist/`로 복사되어 이미지에 포함 |
| `scripts/sync-scaffolds.cjs` | SoT `scaffolds/` → `public/scaffolds/` (gitignore) |
| `Dockerfile` · `nginx.conf` | repo-root build · 이미지에 굽는 정적 서버 (`listen 8080` · `/v1` → control-admin) |
| `dist/` | Vite 빌드 산출 (이미지에 포함, 클러스터 ConfigMap 아님) |

---

## Commands

```bash
bash deploy/scripts/build-admin-images.sh
bash deploy/scripts/check-admin-ui.sh
bash deploy/scripts/check-admin-ui-mvp.sh
bash deploy/scripts/apply-admin-ui.sh
# lab wipe only: bash deploy/scripts/init-control-meta.sh
cd services/admin-ui && npm run sync:scaffolds && npm test && npm run build
node services/admin-ui/ui.selftest.cjs
node services/control/admin-http.selftest.js
node services/control/pooler-lookup.selftest.js
# local UI: kubectl -n aura port-forward svc/aura-admin-ui 18080:8080
```
