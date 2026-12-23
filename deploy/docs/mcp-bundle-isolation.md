# 테넌트 코드(agent·MCP 번들) 격리

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #11 · #12 · #17 · **§9.1**.
관련: [`egress-block-verify.md`](egress-block-verify.md)(검증) · [`external-rag-mcp.md`](external-rag-mcp.md) · [`mcp-streamable-http.md`](mcp-streamable-http.md) · [`high-risk-tenant-nodepool.md`](high-risk-tenant-nodepool.md) · [`../../services/mcp-invoke/DESIGN.md`](../../services/mcp-invoke/DESIGN.md).

**전제 (2026-12-23):** 번들은 **내부 직원만** 올린다. 외부 고객이 직접 올리게 되면 [다시 정할 것](#외부-고객이-번들을-올리게-되면)부터 끝낸다.
**Non-goals:** 테넌트별 파드 분리 · NATS mTLS([`nats-mtls-secrets.md`](nats-mtls-secrets.md)) · 외부 RAG 엔진 설치.

---

## 구성

| # | 층 | 막는 것 | 상태 |
|---|----|---------|------|
| 1 | 컨테이너 권한 축소 | 번들이 root·시스템 권한을 쓰는 것 | 매니페스트 있음 |
| 2 | Egress NetworkPolicy | 번들이 DB·관리 API·내부망에 접속하는 것 | 매니페스트 있음 |
| 3 | 정적 분석 | 실수와 단순한 악성 코드가 활성화되는 것 | 미구현 |
| 4 | 외부 주소 등록 + 프록시 | 등록하지 않은 외부로 데이터가 나가는 것 | 미구현 |

플랫폼이 서명한 번들도 똑같이 적용한다. 서명·checksum은 «누가 만들었나»만 말하고 권한을 넓히지 않는다.

Gateway · LLM Gateway · NATS · Pooler · `svc-control`은 테넌트 코드를 싣지 않으므로 대상이 아니다.

---

## 1. 컨테이너 권한

[`../k8s/runtime-envs/`](../k8s/runtime-envs/) 네 Environment의 런타임 컨테이너: 비root(65532) · 권한 상승 금지 · capability 전부 제거 · seccomp `RuntimeDefault`.

- 65532는 Fission fetcher의 사용자다. 번들과 시크릿 파일의 소유자라 같은 번호여야 읽을 수 있다.
- user namespace(`hostUsers`)는 Fission 1.27이 Environment에서 파드로 전달하지 않아 쓰지 않는다.
- 서버 커널은 공유한다. 커널 취약점을 이용한 탈출은 막지 못한다(gVisor의 일).

**gVisor(`runsc`) · Kata는 지금 쓰지 않는다.** 노드에 설치되어 있지 않다. [`runtimeclass-gvisor.yaml`](../k8s/sandbox-egress/runtimeclass-gvisor.yaml)은 남겨 두되 적용 목록에서 뺐다 — RuntimeClass만 있으면 설치된 것처럼 보이고, 지정한 파드는 뜨지 않는다.

---

## 2. Egress — `default` 전체 deny-default

번들은 Fission이 `default`에 띄우는 파드에서 돈다. 정책은 라벨이 아니라 **네임스페이스 전체**(`podSelector: {}`)에 걸어, 새 파드도 처음부터 막힌다. Fission 빌더와 스모크 파드도 함께 막힌다(zip은 미리 빌드하므로 빌더에 외부 접속이 필요 없다).

| 대상 | 정책 파일 (`deploy/k8s/sandbox-egress/`) |
|------|------------------------------------------|
| NATS 4222 · LLM Gateway · `control-resolve` · RustFS(object store `aura-content`) · Fission `storagesvc` · 클러스터 DNS | `networkpolicy-sandbox-egress.yaml` |
| K8s API (fetcher · 입력 시크릿 읽기) | `apply-sandbox-egress.sh`가 클러스터 주소로 생성 |
| 클러스터 **안의** MCP·엔진 (`didimrag-engine` · `sql-mcp`) | `networkpolicy-mcp-targets.yaml` — 대상마다 규칙 하나 |
| Pooler 5432 (체크포인트) | `networkpolicy-checkpoint-pooler.yaml` |
| 공인 주소의 443 | `networkpolicy-external-https.yaml` — **임시**. 4번이 되면 파일을 지운다 |

막히는 것: PG primary · `control-admin` · Gateway · NATS 모니터링 · 메타데이터 주소 · 사설 IP · 443 밖의 외부 포트. Pooler 5432는 체크포인트용으로 연다.

- 대상은 **네임스페이스와 파드를 함께** 적는다. `aura`나 `didimrag`를 통째로 열면 그 안의 DB까지 열린다. YAML에서 `podSelector` 앞에 `-`를 붙이면 «그리고»가 «또는»이 된다.
- 포트는 Service가 아니라 파드의 포트다.
- Pooler 5432는 `networkpolicy-checkpoint-pooler.yaml`이 연다. PG primary(`aura-pg-rw`)는 닫아 둔다. DSN은 agent-invoke Function Secret `aura-agent-pg`에만 둔다.
- 클러스터 안에 MCP를 새로 설치하면 `networkpolicy-mcp-targets.yaml`에 규칙을 더한다.

```bash
bash deploy/scripts/apply-sandbox-egress.sh --print   # 보기만
bash deploy/scripts/apply-sandbox-egress.sh           # 적용
kubectl -n default delete networkpolicy -l aura.sandbox/role=egress-allowlist   # 되돌리기
```

---

## 3. 정적 분석 (미구현)

번들을 활성화할 때 서버에서 검사하고 결과를 Admin에 보여 준다. 처음에는 모두 경고로 시작해 기존 번들의 오탐을 정리한 뒤 거부로 바꾼다.

| 처리 | 대상 |
|------|------|
| 거부 | 명령 실행 · `eval` · `/secrets` 접근 · 코드에 적힌 키 |
| 경고 | 허용 목록 밖 패키지 · 등록하지 않은 외부 주소 · 난독화 의심 |

실행 중에 만들어지는 코드는 잡지 못한다. 1·2·4를 대신하지 않는다.

---

## 4. 외부 주소 등록 (미구현)

- **K8s 밖으로 나가는 주소만** 등록한다. 클러스터 안의 대상은 2번 정책의 일이다.
- Admin에서 번들을 등록할 때 `host:port`로 적는다(`mcp_connectors/*/register.example.json`의 `egress_hosts`가 같은 뜻). 여러 개 가능.
- **등록하면 바로 허용된다.** 승인 절차는 뒤로 미룬다. 누가 무엇을 등록했는지는 `control_audit`에 남긴다.
- NetworkPolicy는 도메인을 모르므로 `aura-mcp-proxy`를 두고, 등록된 주소만 통과시킨다. 그 뒤 임시 443을 닫는다.
- 여러 번들이 한 파드를 쓰므로 허용 목록은 **전체 공통**이다. 한 번들이 등록한 주소는 다른 번들도 접속할 수 있다.

`services/mcp-invoke/nodejs/egress-allowlist.js`는 판정 함수뿐이고 실행 경로에서 부르지 않는다.

---

## 남는 위험

- **같은 파드의 번들끼리는 격리되지 않는다.** 여러 테넌트의 번들이 한 프로세스에 올라간다.
- mcp-invoke 파드에는 입력 시크릿을 읽는 토큰(`aura-mcp-input-reader`)이 있어, 번들이 이 파일을 읽고 시크릿 이름을 알면 다른 테넌트의 값을 읽을 수 있다. 정적 분석이 단순한 접근은 잡지만 우회할 수 있다.

## 외부 고객이 번들을 올리게 되면

아래가 끝나기 전에는 열지 않는다: 시크릿 토큰을 번들 밖으로 분리 · 테넌트별 파드(또는 프로세스) · gVisor(고위험은 Kata) · 외부 주소 승인.

---

## Commands

```bash
bash deploy/scripts/check-mcp-bundle-isolation.sh
bash deploy/scripts/check-egress-block-verify.sh
bash deploy/scripts/smoke-sandbox-egress.sh   # lab: 임시 네임스페이스에서 실제 허용·차단 확인
```
