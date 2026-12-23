# 외부 주소 등록 + `aura-egress-proxy`

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §9.1 · 격리 정책 정본: [`mcp-bundle-isolation.md`](mcp-bundle-isolation.md).
코드: `services/control/{egress-hosts.js,src/egress_proxy.rs}` · 매니페스트: [`deploy/k8s/egress-proxy/`](../k8s/egress-proxy/).

번들·원격 MCP·A2A 에이전트가 **K8s 밖으로** 나갈 때 접속할 주소를 Admin에서 등록한다. 등록하면 바로 허용된다(승인은 후속). 클러스터 안의 대상은 등록하지 않는다 — [`networkpolicy-mcp-targets.yaml`](../k8s/sandbox-egress/networkpolicy-mcp-targets.yaml).

## 등록

`source_meta.egress_hosts` = `["www.googleapis.com:443", …]` (버전마다 따로 · 최대 32개).

| 규칙 | 내용 |
|------|------|
| 형식 | `host` 또는 `host:port`. 포트 생략 = 443. 소문자로 저장. URL·경로·와일드카드 불가 |
| 거부 | 클러스터 이름(`.svc` · `.cluster.local` · `.local` · `.internal` · 점 없는 이름) · 사설·루프백·메타데이터 IP → `400 egress_host_internal` |
| 권한 | **Admin(ops)만**. Chat 사용자가 `egress_hosts`를 보내면 `403 egress_admin_only` |
| 자동 추가 | ops가 `aura:streamableHttp`·`aura:a2a`를 등록하면 `mcp_endpoint`·`a2a_endpoint`의 외부 주소. Chat 사용자가 만든 것에는 넣지 않는다 |
| 수정 | `PUT /v1/sources/{id}/egress` `{ "egress_hosts": [...] }` — 번들 내용이 아니라 운영 허가라서 이미 활성화된 버전도 바꾼다. 새 버전을 만들지 않는다 |
| 감사 | `control_audit` `source.egress` · `detail` = 이전·이후 목록 |

효력은 `status=active`인 버전에만 있다. Retire하면 그 버전의 주소도 닫힌다.

여러 번들이 한 파드를 쓰므로 허용 목록은 **전체 테넌트 공통**이다. 한 번들이 등록한 주소는 다른 번들도 접속할 수 있다.

## 프록시

Function 파드 → `HTTPS_PROXY`(Environment 환경변수) → `aura-egress-proxy` → 외부.

- `CONNECT host:port`만 받는다. TLS는 풀지 않으므로 내용은 보지 못한다. 평문 HTTP는 지원하지 않는다.
- 목록은 5초마다 DB에서 읽는다. 읽지 못하면 마지막 목록을 계속 쓴다. 한 번도 못 읽었으면 Ready가 아니다.
- 이름을 풀어서 나온 **공인 IPv4로만** 접속한다. 등록한 이름이 사설 IP를 가리켜도 내부로 들어갈 수 없다.
- 로그: `allow`/`would_deny`/`deny`와 `host:port`. 경로·헤더는 남기지 않는다.

| `AURA_EGRESS_MODE` | 등록하지 않은 주소 |
|--------------------|--------------------|
| `observe` | 통과시키고 `would_deny`로 기록 |
| 그 밖(기본 `enforce`) | `403` · 본문 `egress_not_registered` |

번들은 고칠 필요가 없다: Node 22.21+ `fetch`·`https`는 `NODE_USE_ENV_PROXY=1`, Python `urllib`·`httpx`·`requests`는 `HTTPS_PROXY`를 따른다. `aiohttp`는 `trust_env=True`가 필요하다. `NO_PROXY`는 클러스터 이름과 K8s API다.

환경변수는 번들이 무시할 수 있다. 실제 강제는 NetworkPolicy가 하므로 임시 443([`networkpolicy-external-https.yaml`](../k8s/sandbox-egress/networkpolicy-external-https.yaml))을 지워야 완성된다.

## 켜는 순서

매니페스트의 기본은 `enforce`다. 랩은 2026-12-23에 `enforce`로 바꿨고 임시 443 정책은 남아 있다(4단계까지 완료). 이미 커넥터를 쓰고 있는 클러스터에 처음 적용할 때는 매니페스트를 `observe`로 바꿔서 시작한다.

1. 배포 (`observe`): `apply-ghcr-pin.sh`로 프록시를 먼저 띄우고, Ready가 된 뒤 `deploy/k8s/runtime-envs`와 `apply-sandbox-egress.sh`를 적용한다. 순서가 바뀌면 외부 접속이 모두 끊긴다.
2. Admin → Sources → **Addresses**에서 쓰고 있는 버전의 주소를 등록한다. 커넥터별 주소는 `mcp_connectors/*/register.example.json`의 `egress_hosts`.
3. 프록시 로그에 필요한 주소의 `would_deny`가 없는지 본다. `registry.npmjs.org`는 등록하지 않는다 — Node 런타임이 `npm start`로 뜰 때 하는 npm 새 버전 확인이고, 거부돼도 정상으로 뜬다.
4. `AURA_EGRESS_MODE=enforce`. 되돌릴 때는 `observe`.
5. 임시 443 정책 삭제. 그 전에는 프록시를 거치지 않는 접속을 막지도 기록하지도 못한다.

`enforce`에서는 새 커넥터의 주소를 먼저 등록해야 외부로 접속된다. 등록하지 않은 주소는 `deny … not_registered`로 남는다.

```bash
kubectl -n aura logs -l app.kubernetes.io/name=aura-egress-proxy --prefix --tail=-1 | grep deny
```

## Commands

```bash
node services/control/egress-hosts.selftest.js
cargo test -p aura-control egress
bash deploy/scripts/smoke-egress-proxy.sh   # lab: 임시 네임스페이스에서 프록시 경유 확인
```
