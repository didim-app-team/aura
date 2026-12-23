# Tools for the backup CronJob (deploy/k8s/backup). Build context: this directory.
# pg_dump must be at least as new as the server: the CNPG operator's default is PostgreSQL 18.
FROM postgres:18-bookworm
ARG TARGETARCH
ARG KUBECTL_VERSION=v1.34.2
ARG KUBECTL_SHA256_amd64=9591f3d75e1581f3f7392e6ad119aab2f28ae7d6c6e083dc5d22469667f27253
ARG KUBECTL_SHA256_arm64=95df604e914941f3172a93fa8feeb1a1a50f4011dfbe0c01e01b660afc8f9b85
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends age ca-certificates curl python3; \
    curl -fsSLo /usr/local/bin/kubectl "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${TARGETARCH}/kubectl"; \
    eval "sum=\$KUBECTL_SHA256_${TARGETARCH}"; \
    echo "${sum}  /usr/local/bin/kubectl" | sha256sum -c -; \
    chmod 0755 /usr/local/bin/kubectl; \
    apt-get purge -y --auto-remove curl; \
    rm -rf /var/lib/apt/lists/*
COPY aura_backup.py /usr/local/bin/aura-backup
RUN chmod 0755 /usr/local/bin/aura-backup
USER 10001:10001
ENTRYPOINT ["aura-backup"]
