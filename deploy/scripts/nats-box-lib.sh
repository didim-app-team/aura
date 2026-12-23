# Sourced. A nats-box pod that also reaches an mTLS NATS: the nats CLI reads NATS_CA, NATS_CERT and
# NATS_KEY. The certificate is optional (nats-certs.sh client aura-ops), so plaintext NATS works too.
run_nats_box() { # namespace pod image seconds
  local overrides
  overrides="$(python3 - "$2" <<'PY'
import json, sys
secret = "nats-tls.aura-ops"
env = [{"name": n, "valueFrom": {"secretKeyRef": {"name": secret, "key": f"NATS_TLS_{k}_FILE", "optional": True}}}
       for n, k in (("NATS_CA", "CA"), ("NATS_CERT", "CERT"), ("NATS_KEY", "KEY"))]
print(json.dumps({"spec": {
    "volumes": [{"name": "nats-tls", "secret": {"secretName": secret, "optional": True}}],
    "containers": [{"name": sys.argv[1], "env": env,
                    "volumeMounts": [{"name": "nats-tls", "mountPath": "/etc/nats-tls", "readOnly": True}]}]}}))
PY
)"
  kubectl -n "$1" run "$2" --restart=Never --image="$3" --override-type=strategic --overrides="$overrides" \
    --command -- sleep "$4"
}
