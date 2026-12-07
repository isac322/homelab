# syntax=docker/dockerfile:1.7
# Full issue-execution builder runtime for bulgasaribot-worker (agent-builder namespace).
# Build context: apps/objects (linux/arm64).
FROM node:24-bookworm-slim AS ts-builder

RUN corepack enable && corepack prepare pnpm@12.9.0 --activate

WORKDIR /app

COPY agent-platform/package.json agent-platform/pnpm-lock.yaml agent-platform/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY agent-platform/tsconfig.json ./
COPY agent-platform/scripts ./scripts
COPY agent-platform/src ./src
COPY agent-platform/profiles ./profiles

RUN pnpm build && pnpm build:bundle && pnpm prune --prod

FROM docker:29.10.0-cli@sha256:34507eb5069d8be82c95dd3b6987d4250fd5fee49b82e2509b7d7a7030740d6d AS docker-cli

FROM node:24-bookworm-slim AS runtime

ARG GH_VERSION=2.105.0
ARG GH_SHA256=b1278c75107423d818f1937fd92cafc9e5e9b606631568f68d7fb816f5885a02
ARG RUSTUP_VERSION=1.29.3
ARG RUSTUP_SHA256=9f608c142e0e38a78957d0661ba1dfaf0b6fb37184cfaa4b9a0aa57af6184282
ARG SCCACHE_VERSION=0.19.0
ARG SCCACHE_SHA256=3e47fc4a71b1ddd1b4294a0de9d34498922fdf41e3cd0bda5df3954e3d6deb9d
ARG GO_VERSION=1.27.4
ARG GO_SHA256=3392582988a273a87ab5043ee1b2c9c17a2c3c00580bf9326c47a2e0aaaeac92

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential \
    ca-certificates \
    cmake \
    curl \
    git \
    less \
    openssh-client \
    pkg-config \
    procps \
    python3 \
    ripgrep \
    tini \
  && rm -rf /var/lib/apt/lists/*

RUN curl -fsSLo /tmp/gh.tar.gz "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_arm64.tar.gz" \
  && echo "${GH_SHA256}  /tmp/gh.tar.gz" | sha256sum -c - \
  && tar -xzf /tmp/gh.tar.gz --strip-components=2 -C /usr/local/bin "gh_${GH_VERSION}_linux_arm64/bin/gh" \
  && rm /tmp/gh.tar.gz

COPY agent-platform/tools/package.json agent-platform/tools/package-lock.json /opt/agent-platform/tools/
COPY agent-platform/patches/codegraph-1.6.3-cold-proxy.patch /tmp/codegraph-1.6.3-cold-proxy.patch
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

RUN curl -fsSLo /tmp/rustup-init "https://static.rust-lang.org/rustup/archive/${RUSTUP_VERSION}/aarch64-unknown-linux-gnu/rustup-init" \
  && echo "${RUSTUP_SHA256}  /tmp/rustup-init" | sha256sum -c - \
  && chmod 0755 /tmp/rustup-init \
  && RUSTUP_HOME=/tmp/rustup-build CARGO_HOME=/usr/local/cargo /tmp/rustup-init -y --no-modify-path --profile minimal --default-toolchain none \
  && rm -rf /tmp/rustup-init /tmp/rustup-build

RUN curl -fsSLo /tmp/sccache.tgz "https://github.com/mozilla/sccache/releases/download/v${SCCACHE_VERSION}/sccache-v${SCCACHE_VERSION}-aarch64-unknown-linux-musl.tar.gz" \
  && echo "${SCCACHE_SHA256}  /tmp/sccache.tgz" | sha256sum -c - \
  && tar -xzf /tmp/sccache.tgz --strip-components=1 --no-same-owner -C /usr/local/bin "sccache-v${SCCACHE_VERSION}-aarch64-unknown-linux-musl/sccache" \
  && chmod 0755 /usr/local/bin/sccache \
  && rm /tmp/sccache.tgz \
  && sccache --version

COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/
RUN docker --version && docker buildx version && docker compose version

RUN curl -fsSLo /tmp/go.tgz "https://go.dev/dl/go${GO_VERSION}.linux-arm64.tar.gz" \
  && echo "${GO_SHA256}  /tmp/go.tgz" | sha256sum -c - \
  && tar -xzf /tmp/go.tgz --no-same-owner -C /usr/local \
  && rm /tmp/go.tgz \
  && /usr/local/go/bin/go version

RUN usermod --login agent --home /home/agent node \
  && groupmod --new-name agent node \
  && install -d -o 1000 -g 1000 -m 0700 /home/agent

RUN install -d -m 0755 /etc/issue-agent /opt/issue-agent/bin /opt/issue-agent/sccache-bin /etc/codex /etc/codex/skills /etc/codex/hooks
COPY --chmod=0755 agent-platform/builder/sccache-cc /opt/issue-agent/sccache-bin/cc
RUN for name in gcc c++ g++; do ln -s cc "/opt/issue-agent/sccache-bin/$name"; done
COPY --chmod=0644 agent-platform/builder/gitconfig /etc/issue-agent/gitconfig
COPY --chmod=0644 agent-platform/builder/gitignore /etc/issue-agent/gitignore
COPY --chmod=0755 agent-platform/builder/docker-smoke /opt/issue-agent/bin/docker-smoke

COPY --chmod=0644 agent-platform/codex/config.toml agent-platform/codex/requirements.toml agent-platform/codex/AGENTS.md agent-platform/codex/pr-review.md /etc/codex/
COPY --chmod=0644 agent-platform/codex/builder_managed_config.toml /etc/codex/managed_config.toml
COPY agent-platform/skills/ /etc/codex/skills/
RUN rm -rf /etc/codex/skills/isac-pr-review \
  && find /etc/codex/skills -type d -exec chmod 0755 {} + && find /etc/codex/skills -type f -exec chmod 0644 {} +

WORKDIR /app

COPY --from=ts-builder /app/package.json ./
COPY --from=ts-builder /app/node_modules ./node_modules
COPY --from=ts-builder /app/dist ./dist
COPY --from=ts-builder /app/profiles ./profiles

RUN mkdir -p /workspace /home/agent/checkouts && chown -R 1000:1000 /app /workspace /home/agent

ENV NODE_ENV=production \
    HOME=/home/agent \
    ISSUE_AGENT_CHECKOUTS=/home/agent/checkouts \
    GIT_CONFIG_SYSTEM=/etc/issue-agent/gitconfig \
    GIT_AUTHOR_NAME="bulgasaribot[bot]" \
    GIT_AUTHOR_EMAIL="267780795+bulgasaribot[bot]@users.noreply.github.com" \
    GIT_COMMITTER_NAME="bulgasaribot[bot]" \
    GIT_COMMITTER_EMAIL="267780795+bulgasaribot[bot]@users.noreply.github.com" \
    RUSTUP_HOME=/home/agent/.rustup \
    CARGO_HOME=/home/agent/.cargo \
    RUSTC_WRAPPER=/usr/local/bin/sccache \
    SCCACHE_DIR=/home/agent/.cache/sccache \
    SCCACHE_CACHE_SIZE=5G \
    CMAKE_C_COMPILER_LAUNCHER=/usr/local/bin/sccache \
    CMAKE_CXX_COMPILER_LAUNCHER=/usr/local/bin/sccache \
    CARGO_BUILD_JOBS=4 \
    GOMAXPROCS=4 \
    PATH=/home/agent/.cargo/bin:/usr/local/cargo/bin:/home/agent/go/bin:/usr/local/go/bin:/opt/issue-agent/sccache-bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    CODEGRAPH_NO_DOWNLOAD=1 \
    GH_PROMPT_DISABLED=1 \
    GH_NO_UPDATE_NOTIFIER=1 \
    GIT_TERMINAL_PROMPT=0
RUN printf 'PATH=%s\nexport PATH\n' "$PATH" >/etc/profile.d/00-issue-agent-path.sh

USER 1000:1000
WORKDIR /home/agent
ENTRYPOINT ["/usr/bin/tini", "--", "node", "/app/dist/runtime/entrypoint.js"]
