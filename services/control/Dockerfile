# aura-control-admin — live Pooler + RustFS (admin-ui.md).
# Build context = repo root so activate/presign can require services/object-store/get-object.js.
# Rust resolve remains Dockerfile.resolve; admin live S3/Pooler stays Node until Rust sqlx canary.
FROM node:22-alpine
WORKDIR /app/services/control
COPY services/control/package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY services/control/admin-entrypoint.js \
     services/control/admin-server.js \
     services/control/admin-http.js \
     services/control/principal-hmac.js \
     services/control/acl-enforce.js \
     services/control/chat-history-proxy.js \
     services/control/favorites.js \
     services/control/attachments.js \
     services/control/feedback.js \
     services/control/erasures.js \
     services/control/self-service.js \
     services/control/source-access.js \
     services/control/acl-admin.js \
     services/control/tenant-tx.js \
     services/control/secrets-store.js \
     services/control/inputs-schema.js \
     services/control/egress-hosts.js \
     services/control/bundle-scan.js \
     services/control/bundle-scan-lex.js \
     services/control/bundle-scan-rules.js \
     services/control/bundle-scan-runner.js \
     services/control/bundle-scans.js \
     services/control/inputs-admin.js \
     services/control/bundle-identity.js \
     services/control/retire-dependents.js \
     services/control/tool-policies.js \
     services/control/hitl-audit.js \
     services/control/secrets-rotated.js \
     services/control/quota-rpc.js \
     services/control/evaluations.js \
     services/control/phoenix-client.js \
     services/control/eval-k8s.js ./
COPY services/nats-tls/nats-tls.js /app/services/nats-tls/nats-tls.js
COPY services/object-store/get-object.js /app/services/object-store/get-object.js
COPY services/transit/transit.js /app/services/transit/transit.js
COPY services/object-store/bundle-zip.js /app/services/object-store/bundle-zip.js
USER node
EXPOSE 8080
CMD ["node", "admin-entrypoint.js"]
LABEL org.opencontainers.image.logo="https://raw.githubusercontent.com/yoosungung/aura/main/services/admin-ui/public/aura-logo.jpg" \
      dev.orbstack.icon="https://raw.githubusercontent.com/yoosungung/aura/main/services/admin-ui/public/aura-logo.jpg"
