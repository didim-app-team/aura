# 메모리 임베딩 생성과 벡터 검색

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §6.2.1 · §6.2.3 · §6.3.  
모델 핀: [`memory-embedding-active.md`](memory-embedding-active.md) · 인덱스 수치: [`memory-embed-guard-iterative-scan.md`](memory-embed-guard-iterative-scan.md) · Gateway: [`llm-gateway.md`](llm-gateway.md).

**이 문서 범위:** 언제 어떤 행을 임베딩하는지, 실패하면 어떻게 채우는지, 검색 결과를 어떻게 합치는지.  
**Non-goals:** graph 분기 · 모델 교체 절차([`memory-embeddings-generation.md`](memory-embeddings-generation.md)) · rerank.

코드: `services/memory/src/embed.rs` · `recall.rs` · `services/llm-gateway/src/embeddings.rs`.

---

## 생성

| 경로 | 동작 |
|------|------|
| capture | 저장이 커밋된 **뒤** 방금 저장한 행만 임베딩(5초 제한). 실패해도 capture는 성공이고 결과는 done 이벤트 `payload.embedding.status`(`done`·`deferred`·`not_configured`) |
| CronJob `aura-memory-embed-cron` | 매시 20분. 모든 테넌트에서 최신 벡터가 없는 행을 채운다 — capture 실패분, 기존 행, 모델 핀 변경 후 전체 |

- 대상: 닫히지 않은(`valid_until IS NULL`) `episodic`(24개월 이내)·`long_term`·`semantic`. `short_term`은 제외한다.
- **최신 판정:** 벡터의 `created_at`에는 원본 행의 `updated_at`을 그대로 적는다. 두 값이 다르면 다시 만든다. 시각의 선후로 비교하면 먼저 시작해 늦게 커밋된 변경을 놓친다.
- 같은 id의 `episodic` 행이 여러 개면(예전 버전은 주제가 이어질 때 행을 추가했다) 가장 최근 행만 쓴다.
- **삭제와의 경합:** 저장할 때 원본 행을 잠그고 본문 해시를 다시 확인한다. 임베딩하는 동안 바뀌거나 지워진 행의 벡터는 저장하지 않으므로, 파기된 내용의 벡터가 되살아나지 않는다.
- 본문은 앞 8,000자만 쓴다. 그래도 모델 한도를 넘어 거부된 글은 묶음을 나눠 찾아내 `rejected`에 id를 남기고, 나머지는 계속한다. 거부된 글은 매시간 다시 시도되지만 작업 실패는 아니다.
- 일부 테넌트가 실패하면 나머지를 끝낸 뒤 작업을 실패로 끝낸다(`aura.events.memory.embed.error`).

미리보기(개수만 세고 아무것도 바꾸지 않음):

```bash
kubectl -n aura create job embed-preview --from=cronjob/aura-memory-embed-cron --dry-run=client -o json \
  | jq '.spec.template.spec.containers[0].env += [{"name":"AURA_EMBED_DRY_RUN","value":"1"}]' | kubectl apply -f -
```

---

## 검색

1. 기존 조회: 세션 `short_term` + BM25.
2. 질문을 임베딩한다(1초 제한). 질문이 비었거나 세션·사용자가 모두 없으면 생략한다.
3. 활성 `model_key`에서 BM25와 **같은 범위**(테넌트 + 사용자 또는 세션)의 가까운 50건을 한 SQL로 찾는다.
4. 유사도 **0.45** 미만은 버린다.
5. `short_term`을 앞에 두고, BM25와 벡터 순위를 RRF(`k=60`)로 합친다. 같은 내용은 하나로 묶는다. `source` = `bm25`·`vector`·`bm25+vector`.

임베딩이나 벡터 검색이 실패하면 1번 결과만으로 응답하고 `payload.vector`에 표시한다: `used`·`skipped`·`unavailable`·`not_configured`.

### 유사도 하한 0.45의 근거

벡터 검색은 관련이 없어도 항상 "가장 가까운" 결과를 돌려주므로 하한이 필요하다. 한국어 기억 14건 × 질문 23건을 랩 `BAAI/bge-m3`로 측정했다(2026-12-22).

| 하한 | 관련 쌍 유지 | 무관한 쌍 통과 |
|------|--------------|----------------|
| **0.45** | 15/15 | 19/307 |
| 0.48 | 15/15 | 7/307 |
| 0.50 | 13/15 | 2/307 |

관련 쌍의 최저값이 0.497이라, 표본이 작은 점을 감안해 여유를 뒀다. 모델을 바꾸면 다시 잰다.

### 인덱스 확인

무작위 1,024차원 벡터 12,000건(큰 테넌트 11,995건, 작은 테넌트 5건)에서, 인덱스를 강제해도 작은 테넌트 5/5건과 행이 적은 사용자 5/5건을 모두 찾았다(21~63 ms). PG는 평소 사용자 범위를 먼저 좁혀 정확히 비교하는 계획을 골랐다(1 ms 미만).

---

## 검증

```bash
bash deploy/scripts/check-memory-embed.sh
bash deploy/scripts/check-memory-recall.sh
bash deploy/scripts/smoke-memory-lifecycle.sh   # 임시 DB + 실제 Pooler + 실제 모델
```
