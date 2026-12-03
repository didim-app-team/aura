#!/usr/bin/env bash
# Lab only. Creates S3 bucket aura-hydradb on the existing Aura RustFS,
# and copies rustfs-root keys into ns hydradb as hydradb-rustfs-creds.
# Does NOT run in CI. Does NOT touch apply-product / deploy/k8s product path.
set -euo pipefail

AURA_NS="${AURA_NAMESPACE:-aura}"
HYDRA_NS="${HYDRADB_NAMESPACE:-hydradb}"
ENDPOINT="${AURA_S3_ENDPOINT:-http://rustfs.${AURA_NS}.svc.cluster.local:9000}"
REGION="${AURA_S3_REGION:-us-east-1}"
BUCKET="${HYDRADB_S3_BUCKET:-aura-hydradb}"
AWSCLI_IMAGE="${AURA_AWSCLI_IMAGE:-amazon/aws-cli:2.27.25}"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

command -v kubectl >/dev/null || fail "kubectl required"
kubectl -n "$AURA_NS" get sts rustfs >/dev/null 2>&1 || fail "rustfs StatefulSet missing in ns $AURA_NS"
kubectl -n "$AURA_NS" get secret rustfs-root >/dev/null 2>&1 || fail "secret rustfs-root missing (run deploy/k8s/rustfs/bootstrap.sh first)"

AK="$(kubectl -n "$AURA_NS" get secret rustfs-root -o jsonpath='{.data.RUSTFS_ACCESS_KEY}' | base64 -d)"
SK="$(kubectl -n "$AURA_NS" get secret rustfs-root -o jsonpath='{.data.RUSTFS_SECRET_KEY}' | base64 -d)"
[[ -n "$AK" && -n "$SK" ]] || fail "rustfs-root empty"

kubectl get ns "$HYDRA_NS" >/dev/null 2>&1 || kubectl create ns "$HYDRA_NS"

kubectl -n "$HYDRA_NS" delete secret hydradb-rustfs-creds --ignore-not-found
kubectl -n "$HYDRA_NS" create secret generic hydradb-rustfs-creds \
  --from-literal=ACCESS_KEY_ID="$AK" \
  --from-literal=ACCESS_SECRET_KEY="$SK"
ok "hydradb-rustfs-creds in ns $HYDRA_NS (lab: same keys as rustfs-root; bucket isolation only)"

kubectl -n "$AURA_NS" delete pod hydradb-bucket-bootstrap --ignore-not-found --wait=true 2>/dev/null || true
cat <<EOF | kubectl -n "$AURA_NS" apply -f -
apiVersion: v1
kind: Pod
metadata:
  name: hydradb-bucket-bootstrap
  labels:
    app.kubernetes.io/part-of: aura-external-rag
    app.kubernetes.io/name: hydradb-bucket-bootstrap
spec:
  restartPolicy: Never
  containers:
    - name: aws
      image: ${AWSCLI_IMAGE}
      command: ["sleep", "600"]
      env:
        - name: AWS_ACCESS_KEY_ID
          value: "$AK"
        - name: AWS_SECRET_ACCESS_KEY
          value: "$SK"
        - name: AWS_DEFAULT_REGION
          value: "$REGION"
        - name: AWS_EC2_METADATA_DISABLED
          value: "true"
EOF
kubectl -n "$AURA_NS" wait --for=condition=Ready pod/hydradb-bucket-bootstrap --timeout=180s
kubectl -n "$AURA_NS" exec hydradb-bucket-bootstrap -- \
  aws configure set default.s3.addressing_style path
kubectl -n "$AURA_NS" exec hydradb-bucket-bootstrap -- \
  aws --endpoint-url "$ENDPOINT" s3 mb "s3://$BUCKET" 2>/dev/null \
  || kubectl -n "$AURA_NS" exec hydradb-bucket-bootstrap -- \
    aws --endpoint-url "$ENDPOINT" s3api head-bucket --bucket "$BUCKET"
ok "bucket s3://$BUCKET at $ENDPOINT"

kubectl -n "$AURA_NS" delete pod hydradb-bucket-bootstrap --ignore-not-found --wait=true 2>/dev/null || true
echo "bootstrap-bucket: PASS"
