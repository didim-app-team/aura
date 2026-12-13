# unwind-bulk-load (참고 로더)

셀프호스트 HydraDB에 **nodes → edges** 순으로 OpenCypher `UNWIND` 배치를 넣는 얇은 Node CLI.  
ETL/스케줄/소스 수집은 **이 도구 밖**(별도 repo·테넌트 SoR). 제품 `apply-product` 경로 아님.

계약 근거: 업스트림 [cypher-compat.md](https://github.com/hydra-db/hydradb/blob/main/cypher-compat.md) · [USING-HYDRADB.md](https://github.com/hydra-db/hydradb/blob/main/USING-HYDRADB.md) — 배치 ≤1024, 노드 라벨 먼저, 속성 타입 = string|number|boolean.

## Commands

```bash
# 단위 테스트 (live Hydra 불필요)
node external_rags/hydradb/install/unwind-bulk-load/load.selftest.js

# 랩: port-forward 후 샘플 적재
TOKEN="$(kubectl -n hydradb get secret hydradb-auth-token -o jsonpath='{.data.auth-token}' | base64 -d)"
kubectl -n hydradb port-forward svc/hydradb-https 8443:8443 &
node external_rags/hydradb/install/unwind-bulk-load/load.js \
  --nodes external_rags/hydradb/install/unwind-bulk-load/fixtures/nodes.jsonl \
  --edges external_rags/hydradb/install/unwind-bulk-load/fixtures/edges.jsonl \
  --url http://127.0.0.1:8443 \
  --token "$TOKEN" \
  --namespace aura-lab \
  --graph-id default \
  --cell-id cell-0
```

## 입력

### nodes.jsonl

줄당 객체. `id`(정수)·`label`(식별자) 필수. **나머지 키 = 노드 속성**(스칼라만).

```jsonl
{"id":1,"label":"Person","name":"Alice","city":"Seoul"}
{"id":2,"label":"Person","name":"Bob"}
{"id":3,"label":"Org","name":"Acme"}
```

### edges.jsonl

| 모드 | 필수 필드 | 동작 |
|------|-----------|------|
| 토폴로지만 | `src`, `dst`, `type` | `CREATE (a)-[:TYPE]->(b)` |
| 속성 포함 | 위 + **`id`**(관계 id) + 속성 키들 | `MATCH` 라벨 노드 → `MERGE` 엣지 → `SET r.*` |

엔드포인트 라벨은 `src_label`/`dst_label`로 주거나, 같은 실행의 `nodes.jsonl` id로 추론한다.

```jsonl
{"src":1,"dst":2,"type":"FOLLOWS"}
{"id":10,"src":1,"dst":3,"type":"WORKS_AT","since":2021,"role":"eng"}
```

같은 `label` / (`type`[+엔드포인트 라벨])끼리 묶은 뒤 `--chunk`(기본 **1000**, 상한 1024)로 자른다.

## 속성 · 벡터

- **허용 값:** string · number · boolean 만. 배열·객체·null은 거부.
- **벡터(embedding float[])는 Hydra 그래프 속성에 넣을 수 없음** (엔진 타입·VECTOR index 없음).
- 의미 검색은 Aura `aura.rpc.memory.recall` / PG halfvec 등 **벡터 SoR**에 두고, 그래프에는 `embedding_ref`(문자열 id) 같은 **참조만** 넣는 패턴을 권장한다.

```jsonl
{"id":1,"label":"Person","name":"Alice","embedding_ref":"mem_item_abc"}
```

클라우드 Hydra `/context/ingest` 벡터스토어는 **이 팩·로더 범위 밖**.

## 환경 변수 (플래그 대체)

| 변수 | 플래그 | 기본 |
|------|--------|------|
| `GRAPH_HTTP_URL` | `--url` | (필수) |
| `GRAPH_AUTH_TOKEN` | `--token` | (빈면 Authorization 생략) |
| `GRAPH_NAMESPACE` | `--namespace` | `aura-lab` |
| `GRAPH_ID` | `--graph-id` | `default` |
| `GRAPH_CELL_ID` | `--cell-id` | `cell-0` |
