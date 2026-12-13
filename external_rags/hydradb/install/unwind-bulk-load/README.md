# unwind-bulk-load (참고 로더)

셀프호스트 HydraDB에 **nodes → edges** 순으로 OpenCypher `UNWIND` 배치를 넣는 얇은 Node CLI.  
ETL/스케줄/소스 수집은 **이 도구 밖**(별도 repo·테넌트 SoR). 제품 `apply-product` 경로 아님.

계약 근거: 업스트림 [USING-HYDRADB.md](https://github.com/hydra-db/hydradb/blob/main/USING-HYDRADB.md) Batch writes — 배치 ≤1024, 라벨 먼저, 엣지 `CREATE`(UNWIND 아래 `MERGE` 엣지 거부).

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

`nodes.jsonl` — 줄당 객체. `id`(정수)·`label`(식별자) 필수. 나머지 키는 노드 속성.

```jsonl
{"id":1,"label":"Person","name":"Alice"}
{"id":2,"label":"Person","name":"Bob"}
```

`edges.jsonl` — 줄당 객체. `src`·`dst`(정수)·`type`(관계 타입 식별자) 필수.

```jsonl
{"src":1,"dst":2,"type":"FOLLOWS"}
```

같은 `label`/`type`끼리 묶은 뒤 `--chunk`(기본 **1000**, 상한 1024)로 잘라 요청한다.

## 환경 변수 (플래그 대체)

| 변수 | 플래그 | 기본 |
|------|--------|------|
| `GRAPH_HTTP_URL` | `--url` | (필수) |
| `GRAPH_AUTH_TOKEN` | `--token` | (빈면 Authorization 생략) |
| `GRAPH_NAMESPACE` | `--namespace` | `aura-lab` |
| `GRAPH_ID` | `--graph-id` | `default` |
| `GRAPH_CELL_ID` | `--cell-id` | `cell-0` |
