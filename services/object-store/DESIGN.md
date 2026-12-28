# object-store (번들 GetObject)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §8 · §1 #11 · #12.  
버킷·prefix: [`deploy/docs/object-store-content-ref.md`](../../deploy/docs/object-store-content-ref.md).  
매니페스트: [`deploy/k8s/rustfs/`](../../deploy/k8s/rustfs/)(후속) · 이관 [`object-store-rustfs-migration.md`](../../deploy/docs/object-store-rustfs-migration.md).

**이 문서 범위:** `aura-content` 번들 `GetObject` · Function Pod LRU · **테넌트 zip 해제**(`bundle-zip`).  
**Non-goals:** 브라우저 `content_ref` presign PUT · 서명 알고리즘 검증 · Barman 버킷 `aura-pg` · NCP/AWS 전환 · CI 라이브 object-store · Garage 재도입.

---

## 리더

`get-object.js` / `get_object.py`. fetch는 주입하고, 없으면 env의 S3 endpoint(RustFS)로 읽는다. 번들은 `getObject`(`tenants/{t}/bundles/`), Chat 첨부는 `getRefObject`/`get_ref_object`(키가 `tenants/{t}/refs/`로 시작할 때만 · agent-invoke가 사용 · [`chat-attachments.md`](../../deploy/docs/chat-attachments.md) "에이전트 읽기"). control-admin 첨부 업로드는 `putRefObject`로 암호문을 `refs/`에 올린다.

| 조건 | 결과 |
|------|------|
| URI가 `s3://aura-content/`가 아니거나 경로에 `/tenants/{tenant_id}/bundles/`가 없음 | `bundle_uri_tenant_mismatch` |
| `AURA_S3_ENDPOINT` · `AURA_S3_REGION` · `ACCESS_KEY_ID` · `ACCESS_SECRET_KEY` 중 하나 없음 | `object_store_unconfigured` |
| 객체가 없음 | `bundle_missing` |

digest는 `sha256:` + hex. 비교는 호출한 Function과 activate가 한다. 시크릿·본문은 로그에 남기지 않는다. `sig_uri`가 있다는 사실만 게이트다.

**`sig_uri`는 서명이 아니다.** 번들 서명과 그 검증은 아직 구현되지 않았다. 관리 API가 코드 번들을 등록할 때 `unsigned:admin-registered`를 직접 적고, 요청에 온 `sig_uri`는 쓰지 않는다. 이 값은 «관리자가 관리 API로 등록했다»는 표시일 뿐이고, 누가 만들었는지나 내용이 안전한지는 알려 주지 않는다. 파일이 등록 뒤 바뀌지 않았다는 것은 checksum이 확인한다. 값이 비어 있는 옛 행은 실행되지 않는다. 새 버전으로 다시 등록한다.

## Pod LRU

기본 `loadBundle`은 이 프로세스의 LRU다. 키는 `source.checksum`. 값은 sha256이 맞은 바이트만. 바이트 상한 `BUNDLE_CACHE_MAX_BYTES` = **33554432** (32MiB). 그보다 큰 객체는 반환만 하고 저장하지 않는다.

불일치·checksum 실패·`object_store_unconfigured`는 저장하지 않는다. `factory(cfg, secrets_ref)` 인스턴스는 저장하지 않는다. `svc-control` activate는 이 캐시를 쓰지 않고 리더로 매번 `GetObject`한다. 테스트가 `loadBundle`을 넘기면 캐시와 GetObject를 타지 않는다.

---

## Tenant zip

`bundle-zip.js` / `bundle_zip.py` — PK zip → 파일 맵 · `entrypoint` 모듈 로드 · 상대 require/import · `node_modules`/`..` 거부.  
정본: [`deploy/docs/tenant-bundle-multifile.md`](../../deploy/docs/tenant-bundle-multifile.md).

## Commands

```bash
node services/object-store/get-object.selftest.js
node services/object-store/bundle-cache.selftest.js
node services/object-store/bundle-zip.selftest.js
# root shared .venv (see README Quickstart)
.venv/bin/python -m pytest services/object-store/test_get_object.py services/object-store/test_bundle_zip.py
bash deploy/scripts/check-object-store-rustfs.sh
```

랩 apply (CI 아님): `bash deploy/k8s/rustfs/bootstrap.sh` (rustfs-root · apply -k · 버킷 · Garage mirror 시 철거 · Secret upsert) → Secret 마운트 소비자 restart. Secret·`aura-s3`는 `aura`와 `default` 양쪽. 정본 [`deploy/k8s/rustfs/`](../../deploy/k8s/rustfs/) — [`object-store-rustfs-migration.md`](../../deploy/docs/object-store-rustfs-migration.md).
