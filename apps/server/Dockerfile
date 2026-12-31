# syntax=docker/dockerfile:1
# Cloud host plus its web client. Build from the repo root:
#   docker build -f apps/server/Dockerfile -t n8n-werk-server .
#   docker run -p 4317:4317 -e N8N_WERK_SECRET_KEY=... -v n8n-werk-data:/data n8n-werk-server
# Plain HTTP: put it behind Tailscale, or a proxy/platform that adds TLS.
# With N8N_WERK_SANDBOX=box, a second container of this image runs agents' commands, away from the server's secrets.
# It exits if it fails, so give it a restart policy:
#   docker network create werk
#   docker run -d --init --restart unless-stopped --name box --network werk -e N8N_WERK_BOX_TOKEN=... \
#     -v n8n-werk-box:/data n8n-werk-server node --import tsx src/box.ts
# and add to the server's `docker run`:
#   --network werk -e N8N_WERK_SANDBOX=box -e N8N_WERK_BOX_URL=http://box:4318 -e N8N_WERK_BOX_TOKEN=...

# Stage 1: build the static web bundle on the build machine's native architecture (avoids QEMU emulation).
FROM --platform=$BUILDPLATFORM node:24-slim AS web-builder
RUN corepack enable
WORKDIR /app
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1

COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
  pnpm fetch --ignore-scripts --no-trust-lockfile

COPY apps/desktop/package.json apps/desktop/
COPY apps/server/package.json apps/server/
COPY packages/config/package.json packages/config/
COPY packages/core/package.json packages/core/
COPY packages/host/package.json packages/host/
COPY packages/mcp/package.json packages/mcp/
COPY packages/protocol/package.json packages/protocol/
COPY packages/sandbox/package.json packages/sandbox/
COPY packages/telemetry/package.json packages/telemetry/
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
  pnpm install --frozen-lockfile --offline --ignore-scripts --filter @n8n-werk/desktop...

COPY THIRD_PARTY_NOTICES.txt ./
COPY packages ./packages
COPY apps/desktop ./apps/desktop
# Bundling with source maps needs more than Node's default heap of about 2 GB.
RUN NODE_OPTIONS=--max-old-space-size=4096 pnpm --filter @n8n-werk/desktop build:web

# Stage 2: target-arch runtime image with only server + shared workspace dependencies.
FROM node:24-slim
RUN corepack enable && apt-get update && apt-get install -y --no-install-recommends git ca-certificates zsh && rm -rf /var/lib/apt/lists/* \
  && git clone --depth=1 https://github.com/ohmyzsh/ohmyzsh.git /root/.oh-my-zsh \
  && printf 'export ZSH="$HOME/.oh-my-zsh"\nZSH_THEME="robbyrussell"\nplugins=(git)\nsource "$ZSH/oh-my-zsh.sh"\n' > /root/.zshrc
ENV SHELL=/bin/zsh
WORKDIR /app

# COPY keeps the checkout's modes, and one made under umask 077 is closed to the `node` user this image runs as. So each
# COPY whose files stay in the image opens them for reading (the other package.json files are copied again below). Older
# builders know `a+rX` only by the `syntax` line at the top.
COPY --chmod=a+rX pnpm-lock.yaml pnpm-workspace.yaml package.json ./
RUN --mount=type=cache,id=pnpm-store-target,target=/root/.local/share/pnpm/store \
  pnpm fetch --ignore-scripts --no-trust-lockfile

COPY --chmod=a+rX apps/desktop/package.json apps/desktop/
COPY apps/server/package.json apps/server/
COPY packages/config/package.json packages/config/
COPY packages/core/package.json packages/core/
COPY packages/host/package.json packages/host/
COPY packages/mcp/package.json packages/mcp/
COPY packages/protocol/package.json packages/protocol/
COPY packages/sandbox/package.json packages/sandbox/
COPY packages/telemetry/package.json packages/telemetry/
RUN --mount=type=cache,id=pnpm-store-target,target=/root/.local/share/pnpm/store \
  pnpm install --frozen-lockfile --offline --ignore-scripts --filter @n8n-werk/server... --filter .

COPY --chmod=a+rX THIRD_PARTY_NOTICES.txt ./
COPY --chmod=a+rX packages ./packages
COPY --chmod=a+rX apps/server ./apps/server
COPY --chmod=a+rX --from=web-builder /app/apps/desktop/out/web /app/apps/desktop/out/web
# The empty .zshrc keeps a terminal of the `node` user from opening on zsh's new-user menu.
RUN mkdir -p /data && chown node:node /data && install -o node -g node /dev/null /home/node/.zshrc

# Keep image defaults under legacy N8N_LOOP_* names so runtime overrides work with either N8N_WERK_* or N8N_LOOP_*.
# Omit N8N_LOOP_PORT so Cloud Run / PaaS injected PORT is respected (apps/server/src/env.ts defaults to 4317).
ENV N8N_LOOP_DATA_DIR=/data \
    N8N_LOOP_WEB_DIR=/app/apps/desktop/out/web \
    N8N_LOOP_HOST=0.0.0.0
VOLUME /data
# 4317 is the server's port and 4318 the box's (src/box.ts); each container listens on one of them.
EXPOSE 4317 4318
USER node
WORKDIR /app/apps/server
CMD ["node", "--import", "tsx", "--import", "@n8n-werk/host/raw-loader", "src/main.ts"]
