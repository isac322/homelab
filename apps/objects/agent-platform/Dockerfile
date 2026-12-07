# syntax=docker/dockerfile:1.7
# Build context: apps/objects (linux/arm64).
FROM node:24-bookworm-slim AS builder

RUN corepack enable && corepack prepare pnpm@12.9.0 --activate

WORKDIR /app

COPY agent-platform/package.json agent-platform/pnpm-lock.yaml agent-platform/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY agent-platform/tsconfig.json ./
COPY agent-platform/scripts ./scripts
COPY agent-platform/src ./src
COPY agent-platform/profiles ./profiles
COPY agent-platform/contracts ./contracts

RUN pnpm build && pnpm build:bundle && pnpm prune --prod

FROM node:24-bookworm-slim AS runtime

ARG GH_VERSION=2.105.0
ARG GH_SHA256=b1278c75107423d818f1937fd92cafc9e5e9b606631568f68d7fb816f5885a02

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    python3 \
    ripgrep \
  && rm -rf /var/lib/apt/lists/*

RUN curl -fsSLo /tmp/gh.tar.gz "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_arm64.tar.gz" \
  && echo "${GH_SHA256}  /tmp/gh.tar.gz" | sha256sum -c - \
  && tar -xzf /tmp/gh.tar.gz --strip-components=2 -C /usr/local/bin "gh_${GH_VERSION}_linux_arm64/bin/gh" \
  && rm /tmp/gh.tar.gz

COPY issue-agent/runner/tools/package.json issue-agent/runner/tools/package-lock.json /opt/agent-platform/tools/
COPY issue-agent/patches/codegraph-1.6.3-cold-proxy.patch /tmp/codegraph-1.6.3-cold-proxy.patch
RUN cd /opt/agent-platform/tools \
  && npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
  && git -C node_modules/@colbymchenry/codegraph-linux-arm64 apply --check /tmp/codegraph-1.6.3-cold-proxy.patch \
  && git -C node_modules/@colbymchenry/codegraph-linux-arm64 apply /tmp/codegraph-1.6.3-cold-proxy.patch \
  && rm /tmp/codegraph-1.6.3-cold-proxy.patch \
  && rm -rf /root/.npm \
  && sed -i 's/const TINY_REPO_FILE_THRESHOLD = 500;/const TINY_REPO_FILE_THRESHOLD = 0;/' \
       /opt/agent-platform/tools/node_modules/@colbymchenry/codegraph-linux-arm64/lib/dist/mcp/tools.js \
  && ln -s /opt/agent-platform/tools/node_modules/@colbymchenry/codegraph/npm-shim.js /usr/local/bin/codegraph \
  && codegraph --version

RUN install -d -m 0755 /etc/codex /etc/codex/skills /etc/codex/hooks
COPY --chmod=0644 agent-platform/codex/config.toml agent-platform/codex/managed_config.toml agent-platform/codex/requirements.toml agent-platform/codex/AGENTS.md /etc/codex/
COPY issue-agent/profile/skills/ /etc/codex/skills/
RUN find /etc/codex/skills -type d -exec chmod 0755 {} + && find /etc/codex/skills -type f -exec chmod 0644 {} +

RUN useradd --create-home --uid 1000 --shell /bin/bash agent || true

WORKDIR /app

COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/profiles ./profiles
COPY --from=builder /app/contracts ./contracts

RUN mkdir -p /workspace && chown -R 1000:1000 /app /workspace

USER 1000:1000

ENV NODE_ENV=production \
    CODEGRAPH_NO_DOWNLOAD=1 \
    GH_PROMPT_DISABLED=1 \
    GH_NO_UPDATE_NOTIFIER=1 \
    GIT_TERMINAL_PROMPT=0
ENTRYPOINT ["node", "/app/dist/runtime/entrypoint.js"]
