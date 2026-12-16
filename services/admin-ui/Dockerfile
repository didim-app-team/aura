# aura-admin-ui — ops SPA + /chat/ Chat SPA + nginx.conf baked.
# Build from repo root: docker build -f services/admin-ui/Dockerfile -t aura/admin-ui:local .
FROM node:22-alpine AS build-admin
WORKDIR /src
COPY services/admin-ui/package.json services/admin-ui/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY services/admin-ui/ ./
COPY scaffolds /tmp/scaffolds-sot
# Shared inputs schema cases (src/lib/bundle-inputs.test.ts · tsc includes tests) — same relative path as in the repo.
COPY services/control/testdata/inputs-schema.cases.json /control/testdata/inputs-schema.cases.json
ENV AURA_SCAFFOLDS_SOT=/tmp/scaffolds-sot
RUN node scripts/sync-scaffolds.cjs --from /tmp/scaffolds-sot
RUN npm run build \
  && test -f dist/aura-logo.jpg \
  && test -f dist/scaffolds/agent-nodejs/main.js \
  && test -f dist/scaffolds/agent-nodejs/package.json \
  && test -f dist/scaffolds/agent-nodejs.zip \
  && test -f dist/scaffolds/mcp-python/requirements.txt \
  && test -f dist/scaffolds/mcp-python.zip

FROM node:22-alpine AS build-chat
WORKDIR /src
COPY services/chat-ui/package.json services/chat-ui/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY services/chat-ui/ ./
RUN npm run build && test -f dist/index.html

FROM nginx:1.27-alpine
COPY services/admin-ui/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build-admin /src/dist /usr/share/nginx/html
COPY --from=build-chat /src/dist /usr/share/nginx/html/chat
EXPOSE 8080
LABEL org.opencontainers.image.logo="https://raw.githubusercontent.com/yoosungung/aura/main/services/admin-ui/public/aura-logo.jpg" \
      dev.orbstack.icon="https://raw.githubusercontent.com/yoosungung/aura/main/services/admin-ui/public/aura-logo.jpg"
