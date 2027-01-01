# docker build -f services/llm-gateway/Dockerfile -t aura/llm-gateway:local .
FROM rust:1.94-bookworm AS builder
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
COPY services/nats-rpc-bridge ./services/nats-rpc-bridge
COPY services/nats-task-bridge ./services/nats-task-bridge
COPY services/gateway ./services/gateway
COPY services/llm-gateway ./services/llm-gateway
COPY services/control ./services/control
COPY services/memory ./services/memory
COPY services/compliance ./services/compliance
COPY services/auth ./services/auth
COPY services/otlp-ingester ./services/otlp-ingester
# nopsy crates are git deps; the image build fetches the pinned rev.
RUN cargo build -p aura-llm-gateway --release

FROM gcr.io/distroless/cc-debian12:nonroot
COPY --from=builder /src/target/release/aura-llm-gateway /aura-llm-gateway
USER nonroot:nonroot
LABEL org.opencontainers.image.logo="https://raw.githubusercontent.com/yoosungung/aura/main/services/admin-ui/public/aura-logo.jpg" \
      dev.orbstack.icon="https://raw.githubusercontent.com/yoosungung/aura/main/services/admin-ui/public/aura-logo.jpg"
ENTRYPOINT ["/aura-llm-gateway"]
