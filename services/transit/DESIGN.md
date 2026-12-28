# transit (OpenBao Transit)

> **제거 예정 (2026-12-28):** OpenBao와 사용자별 키 파기를 쓰지 않기로 했다([ARCHITECTURE.md](../../ARCHITECTURE.md) §9.3). 이 코드와 `crates/aura-transit`은 제거 작업에서 함께 지운다. 새로 참조하지 않는다.

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §9.3 · [`object-store-content-ref.md`](../../deploy/docs/object-store-content-ref.md) · [`compliance-erase.md`](../../deploy/docs/compliance-erase.md).

**이 문서 범위:** 핫 `content_ref` 암복호와 erase 키 파기에 쓰는 Transit 클라이언트. Node `transit.js` · Python `transit.py` · Rust [`crates/aura-transit`](../../crates/aura-transit).  
**Non-goals:** OpenBao를 MCP/agent 시크릿 값 SoR로 쓰기 · 마스터 키에서 사용자 키 유도 · live OpenBao 설치(ROADMAP `@eric`/M5).

| 항목 | 값 |
|------|-----|
| env | `AURA_OPENBAO_ADDR` · `AURA_OPENBAO_TOKEN` · 선택 `AURA_TRANSIT_MOUNT`(기본 `transit`) |
| Fission | Function CRD에는 env가 없다. Node·Python은 env가 비면 `/secrets/default/aura-openbao/{AURA_OPENBAO_ADDR,AURA_OPENBAO_TOKEN}`을 읽는다. Secret은 `aura-agent-invoke` / `-py`에만 마운트한다 |
| HTTP | `{AURA_OPENBAO_ADDR}/v1/{mount}/{path}` — Node · Python · Rust 클라이언트가 같은 URL을 쓴다 |
| kid | 사용자 핫 객체 `tenant:{tenant_id}:user:{user_id}:v{N}` · 사용자 없는 테넌트 객체 `tenant:{tenant_id}:v{N}` · N은 1부터 |
| Transit 이름 | kid의 `:` → `.` (OpenBao 키 이름에 `:` 불가) |
| alg | L0 `AES-256-GCM` · Transit `aes256-gcm96` |
| 테스트 | mock Transit. live destroy CI는 SETUP Non-goal |

키가 없으면 encrypt가 `aes256-gcm96`로 만들고 `deletion_allowed`를 켠다. 파기 뒤 복호는 실패한다.

## Commands

```bash
node services/transit/transit.selftest.js
.venv/bin/python -m pytest services/transit/test_transit.py
cargo test -p aura-transit
```
