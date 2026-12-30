# 백업과 복구

도구: [`services/ops/backup/aura_backup.py`](../../services/ops/backup/aura_backup.py) · 자동 백업 매니페스트: [`deploy/k8s/backup/`](../k8s/backup/) · 테스트: `deploy/scripts/smoke-backup-restore.sh`

> **지금 상태: 준비만 됐다.** 백업을 보관할 장소가 정해지지 않아 **자동 백업은 꺼져 있고, 아직 만들어 둔 백업도 없다.** 랩은 DB·파일·Secret이 디스크 한 개에 있으므로, 그 디스크가 고장 나면 모두 잃는다.

DB, 파일 저장소, K8s Secret을 **암호화된 파일 하나**로 묶는다. 이중화와 특정 시점 복구(PITR)는 다루지 않는다([`pg-ha-pitr-topology.md`](pg-ha-pitr-topology.md)). 백업 뒤에 생긴 데이터는 되살릴 수 없다.

## 무엇이 들어가나

| 들어감 | 내용 |
|--------|------|
| PostgreSQL `aura` | 모든 행 · 스키마 · 소유자 · 권한 · RLS 정책. 역할은 비밀번호 없이 |
| 버킷 `aura-content` | 모든 파일 + Content-Type·사용자 메타데이터 |
| K8s Secret | 아래 목록 |

**들어가지 않음:** NATS(처리 중이던 작업 · 이벤트 · DLQ) · 요청 제한 카운터 · 배포 설정(저장소로 다시 적용) · 손으로 바꾼 설정(예: ConfigMap `default/aura-hitl`의 승인 모드, `aura-llm-gateway-providers`) · 데이터베이스 단위 설정(`ALTER DATABASE … SET`, 지금 쓰지 않음) · 모델 파일 · 다른 네임스페이스의 앱.

### Secret 목록

원칙: **새로 만들 수 있다고 확인된 것만 빼고 모두 담는다.** 모르는 Secret이 조용히 빠지지 않게 하기 위해서다. 예외는 다른 앱도 쓰는 `default`로, Aura 라벨(`app.kubernetes.io/part-of=aura` · `aura.secret/managed=true`)이 있거나 이름이 `aura-naver-search`인 것만 담고 나머지는 이름을 출력한다.

| 꼭 보관(백업에 들어감) | 잃으면 |
|------------------------|--------|
| ns `aura-mcp-secrets` 전체(`aura-shared-*` 공통 · `aus-*` 개인) | 관리자와 사용자가 외부 서비스 키를 전부 다시 입력 |
| ns `default`의 Admin 등록 Secret · `aura-naver-search` | 같음 |
| ns `aura`의 `aura-oauth2-proxy` · `aura-cloudflared-tunnel` · `aura-admin-bearer`(있을 때) | 발급처에서 다시 발급 |

| 새로 만듦(백업에서 빠짐) | 만드는 방법 | 영향 |
|--------------------------|-------------|------|
| `aura-hmac` | `ensure-hmac-secret.sh` | 모두 다시 로그인 |
| `aura-hitl-signing` | `ensure-hitl-signing.sh` | 대기 중이던 도구 승인 무효 |
| `aura-nats-ca` · `aura-nats-mtls` · `nats-tls.*` | `nats-certs.sh` | 없음 |
| `aura-pg-agent` · `aura-agent-pg` | `ensure-agent-checkpoint-dsn.sh`(DDL 스크립트 **뒤에**) | 새 비밀번호. 백업의 것과 달라도 됨 |
| 그 밖의 `aura-pg-*` | CNPG operator | 새 비밀번호. 백업의 것과 달라도 됨 |
| `rustfs-root` · `aura-object-store-creds` | `deploy/k8s/rustfs/bootstrap.sh` | 없음 |
| `ghcr-pull` | GitHub 토큰 새로 발급 | 없으면 이미지를 못 받음 |
| `aura-backup` · `aura-backup-pg` | 이 문서 | 자동 백업 설정을 다시 입력 |
| `aura-erase-log` | [`compliance-erase.md`](compliance-erase.md) «파기 기록 버킷» | 파기 기록 버킷 설정을 다시 입력 |

### DB와 파일의 시점 차이

둘을 같은 순간에 멈춰 찍지는 않는다. **DB를 먼저, 파일을 나중에** 복사한다. 그 사이에 올라온 파일은 DB에 기록이 없는 여분으로만 남는다. 반대로 하면 DB에는 있는데 파일이 없는 경우가 생긴다. 그 사이에 **지워진** 파일은 백업에 없을 수 있고, 있으면 개수를 출력한다. 완전히 맞춰야 하면(서버 이전 등) 서비스를 멈추고 백업한다.

## 키 만들기 (한 번)

암호화는 [`age`](https://github.com/FiloSottile/age) 공개키 방식이다. **서버에는 공개키만 둔다.** 서버가 털려도 이미 만든 백업은 열 수 없다. **개인키를 잃으면 백업을 영영 열 수 없다.**

서버가 아닌 **자기 PC에서** 만든다. 설치: macOS `brew install age` · Windows `winget install FiloSottile.age` · Ubuntu `sudo apt install age`

```bash
age-keygen -o aura-backup-key.txt
```

화면에 나오는 `age1…`이 공개키다. 두 번 실행해 **예비 키까지 두 개** 만들고, 공개키를 쉼표로 이어 쓴다(둘 중 하나로 열 수 있다). 개인키 파일은 비밀번호 관리자나 USB처럼 **백업 파일과 다른 곳에** 나눠 보관한다. 저장소, 서버, 메신저에는 두지 않는다.

## 백업 받아 PC에 두기

`kubectl`이 클러스터 관리자 권한으로 연결된 곳에서 실행한다. `python3`와 `age`가 있어야 한다.

```bash
python3 services/ops/backup/aura_backup.py backup --site lab --recipient age1…,age1… --dest file://$HOME/aura-backups
```

만들어진 `aura-backup-lab-<시각>.tar.age`와 `.sha256`을 PC로 내려받는다(`scp`). 이 폴더는 같은 디스크이므로 **내려받아야 백업이다.** 개인키가 있는 PC에서 열리는지 확인한다.

```bash
python3 services/ops/backup/aura_backup.py verify --file aura-backup-lab-….tar.age --identity aura-backup-key.txt
```

`--identity` 없이 실행하면 손상 여부(checksum)만 본다.

- 평문은 메모리와 파이프로만 지나간다. 디스크에 쓰는 것은 암호화된 파일뿐이고, 비밀 값은 명령행 인자와 출력에 나오지 않는다.
- 실패하면 완성되지 않은 파일을 남기지 않는다.
- 성공한 뒤 **같은 `--site` 이름으로 이 도구가 만든 백업만** 정리한다. 다른 파일은 지우지 않는다. 환경마다 `--site`를 다르게 쓴다.
  - `--keep-days N`(`BACKUP_KEEP_DAYS`, 기본 30)은 이름의 시각이 N일보다 오래된 백업을 지운다. 파기 기록 보관 기간(`AURA_ERASE_LOG_RETENTION_DAYS`, 기본 90)보다 짧아야 한다.
  - `--keep N`은 최신 N개만 남긴다.
  - 정리는 백업이 성공할 때만 돈다. 백업을 멈췄거나 PC에 따로 받아 둔 파일은 직접 지운다.
- S3 호환 저장소: `--dest s3://버킷/경로` + `BACKUP_S3_ENDPOINT` · `BACKUP_S3_REGION` · `BACKUP_S3_ACCESS_KEY_ID` · `BACKUP_S3_SECRET_ACCESS_KEY`. 한 백업은 5GiB까지다. `list` · `fetch --name …`으로 보고 내려받는다.

## 복구

**빈 환경에만** 복구한다. DB에 표가 하나라도 있거나, 버킷에 파일이 있거나, 같은 이름의 Secret이 있으면 아무것도 바꾸지 않고 거부한다. 강제 옵션은 없다. 시작 전에 백업 전체를 풀어 checksum과 형식 버전을 확인한다.

`--confirm` 없이 실행하면 검사만 한다.

```bash
python3 services/ops/backup/aura_backup.py restore --file aura-backup-lab-….tar.age --identity aura-backup-key.txt
```

```bash
python3 services/ops/backup/aura_backup.py restore --file aura-backup-lab-….tar.age --identity aura-backup-key.txt --confirm
```

개인키를 서버 디스크에 두지 않으려면 `--identity -`로 하고 표준 입력으로 넘긴다. 예: `ssh 서버 '… restore … --identity - --confirm' < aura-backup-key.txt`

- DB는 한 트랜잭션이라 실패하면 통째로 되돌아간다. 그 뒤 파일이나 Secret 단계에서 실패하면 일부가 남으므로, 새로 만든 빈 환경에서 처음부터 다시 한다.
- 대상 PostgreSQL의 주 버전은 백업한 서버 이상이어야 한다. **랩은 PG 18이다**(`cluster.yaml`에 버전이 없어 CNPG 기본값. PG 16이라고 적힌 문서와 다르다).
- 백업에 있던 역할이 대상에 없으면 비밀번호 없이 만들고 이름을 출력한다.
- 백업 파일은 공개키만 있으면 누구나 만들 수 있다. **출처를 아는 파일만** 복구한다.

### 새 클러스터로 옮기기 (예: NPU 77번 서버)

> 스크립트는 임시 환경에서 확인했지만, 이 순서 전체를 실제 새 클러스터에서 해 본 적은 없다.

1. 옛 서버: 사용자 접속을 막고 서비스를 멈춘 뒤 백업하고 `verify`한다. 손으로 바꾼 ConfigMap 값을 적어 둔다.
2. 새 서버: 저장소를 **백업할 때와 같은 버전**으로 받고 `install-runtime.sh` → `install-pg-pooler.sh` → `deploy/k8s/rustfs/bootstrap.sh`까지만 실행한다. 버킷이 생기고 비어 있는 상태다.
3. `kubectl apply -f deploy/k8s/mcp-input-secrets/namespace.yaml`
4. **`apply-product.sh`·`apply-control-ddl.sh`·`apply-memory-ddl.sh`보다 먼저 복구한다.** 이 스크립트들이 표를 만들면 복구가 거부된다.
5. `ghcr-pull`과 Secret `aura-erase-log`를 만들고 `nats-certs.sh`를 실행한 뒤, 아래 «개인정보»의 재파기를 끝낸다. 그다음 위 표의 `ensure-*.sh`와 [`SETUP.md`](../SETUP.md)의 제품 설치를 이어서 실행한다. DDL 스크립트는 복구한 DB에 다시 실행해도 된다.
6. 적어 둔 ConfigMap 값을 넣고 로그인 · 지난 대화 · 첨부 열기 · 개인 시크릿을 쓰는 도구를 확인한다.
7. 새 서버를 확인하기 전에는 옛 서버를 지우지 않는다. **둘을 동시에 열지 않는다** — 데이터가 갈라지고 합칠 방법이 없다.

### 개인정보 — 지운 데이터가 되살아난다

백업 뒤에 처리한 개인정보 파기([`compliance-erase.md`](compliance-erase.md))는 복구하면 **취소된 것과 같다.** 지운 대화·파일·개인 시크릿과, 저장소 정리로 삭제된 파일이 돌아온다. 그래서 사용자에게 열기 전에 파기 기록으로 다시 지운다. 규칙은 [`compliance-erase.md`](compliance-erase.md) «백업 복구 뒤 재파기».

- `restore --confirm`은 복구한 DB의 `job_runs`에 `compliance.reerase` 대기 표시를 남긴다. 이 표시가 남아 있는 동안 `apply-product.sh` · `apply-ghcr-pin.sh` · `apply-admin-ui.sh` · `apply-local-auth.sh` · `apply-cloudflared.sh`는 멈추고, 상주 파기 작업자도 쉰다.
- 아래 명령이 DDL을 맞추고 `aura-compliance-erase --reerase` Job을 실행한다. 이미지는 이 기능이 들어간 `sha-<short>` 태그다.

  ```bash
  bash deploy/scripts/restore-reerase.sh sha-<short>
  ```

- 기록을 읽지 못하거나 재파기가 하나라도 끝나지 않으면 실패하고 표시는 남는다. 원인을 고친 뒤 같은 명령을 다시 실행한다. 이미 끝난 요청은 건너뛴다.
- 재파기 전에 모든 테넌트에서 파기 기록에 없는 `approved` · `running` 요청과 그 job run을 취소한다(`cancelled_by = 'backup-restore'`). 취소한 `request_id`는 Job 로그와 `compliance.reerase` 행의 `report.cancelled`에 있다. **필요한 파기는 서비스를 연 뒤 운영자가 다시 요청·승인한다.**
- 기록에 없는 `running` 요청에 파기 흔적이 있으면(`reerase_unlogged_erasure`) 파기 기록이 빠진 것이므로 멈추고 표시는 남는다. 파기 기록 버킷을 확인한다.
- 모든 재파기가 끝나야 표시가 풀리고 제품 설치를 이어갈 수 있다.
- 재파기가 끝난 뒤 사용자에게 열기 전에 만료 정리(`/aura-memory-ttl`)를 한 번 실행한다. 백업은 30일이라 이미 14일이 지난 체크포인트가 돌아올 수 있다. 재파기 대기(`compliance.reerase`) 중에는 TTL이 체크포인트와 원장을 지우지 않는다.
- 수용한 한계: 테넌트 파기 승인 뒤에 만든 백업에서는 기록 없는 `refs/` 파일이 남는다. PITR 복구에는 재파기 대기 표시가 생기지 않으므로 PITR을 실제로 도입할 때 재파기를 연결한다.
- 이미 만든 백업 파일 안에서 한 사람만 지울 수는 없다. 보관 기간이 곧 지운 데이터가 남아 있는 기간이다. 운영 보관 기간은 **30일**이고 `--keep-days`가 정리한다.

## 자동 백업 켜기

`aura-backup` CronJob은 매일 03:00(KST)이지만 `suspend: true`다. 어떤 적용 스크립트도 이 폴더를 적용하지 않는다.

1. **다른 장비의** S3 호환 버킷과 전용 계정을 준비한다. 제품 RustFS는 같은 디스크라 의미가 없다.
2. [`settings.example.yaml`](../k8s/backup/settings.example.yaml)을 **저장소 밖으로** 복사해 채운 뒤 적용한다.
3. 전체 행을 읽는 DB 로그인을 만든다. 표에 `FORCE ROW LEVEL SECURITY`가 걸려 있어 앱 계정으로는 백업할 수 없다.

   ```bash
   kubectl -n aura patch cluster aura-pg --type merge --patch-file deploy/k8s/backup/pg-role.patch.yaml
   ```

   이 patch는 역할 목록을 통째로 바꾼다. 이어서 `ensure-agent-checkpoint-dsn.sh`를 실행해 `aura_agent`를 목록에 다시 넣는다(DB의 역할과 비밀번호는 그 사이에도 그대로다).

4. `cronjob.yaml`의 이미지를 게시된 `aura-backup:sha-<short>`로 바꾸고 적용한다.

   ```bash
   kubectl apply -k deploy/k8s/backup
   ```

5. 한 번 실행하고 로그를 본 뒤, 내려받아 개인키로 `verify`한다.

   ```bash
   kubectl -n aura create job --from=cronjob/aura-backup aura-backup-first
   ```

6. `cronjob.yaml`의 `suspend`를 `false`로 바꿔 다시 적용한다.

ServiceAccount `aura-backup`은 세 네임스페이스의 **Secret을 모두 읽을 수 있다**(이름을 미리 알 수 없어서다). 켜기 전에는 적용하지 않는다. 실패 알림은 없으므로 `kubectl -n aura get jobs`를 직접 봐야 한다.

## 파일 형식 (version 1)

`age`로 암호화한 tar. 순서: `header.json`(형식 이름·버전) → `roles.sql` → `pg/000000…`(`pg_dump -Fc`를 나눈 조각) → `objects/00000000…` → `secrets.json` → `manifest.json`(모든 항목의 크기·SHA-256, 파일의 원래 이름과 헤더). 도구 없이 여는 방법:

```bash
age -d -i aura-backup-key.txt aura-backup-lab-….tar.age | tar -t
```

형식을 바꾸면 버전을 올린다. 도구는 모르는 버전을 거부한다.

## 테스트

`smoke-backup-restore.sh`는 이 컴퓨터의 임시 폴더에 PostgreSQL · RustFS · kube-apiserver를 두 벌 띄우고, 제품 DDL과 가짜 데이터로 백업 → 복구 → 비교(모든 행 · 스키마와 권한 · RLS 동작 · 파일 checksum · Secret)를 한다. 손상·잘못된 키·비어 있지 않은 대상의 거부, CronJob 방식(전용 DB 계정·RBAC·S3·개수·기간 정리)과 복구 뒤 재파기 대기 표시도 본다. 클러스터는 쓰지 않는다.

필요한 프로그램은 PATH에 둔다: PostgreSQL 18 + pgvector · `age`(conda-forge `postgresql=18 pgvector age`) · [RustFS](https://github.com/rustfs/rustfs/releases) · etcd와 kube-apiserver([envtest](https://github.com/kubernetes-sigs/controller-tools/releases)) · `kubectl` · `openssl` · `python3`.

```bash
bash deploy/scripts/smoke-backup-restore.sh
```

**확인하지 못하는 것:** CNPG 파드에 대한 `kubectl exec`와 `port-forward`는 흉내 낸 것으로 대신한다. 이미지 빌드는 PR의 `backup-image` 워크플로가 확인한다.
