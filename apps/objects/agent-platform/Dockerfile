# syntax=docker/dockerfile:1.7
FROM node:24-bookworm-slim AS builder

RUN corepack enable && corepack prepare pnpm@12.9.0 --activate

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY tsconfig.json ./
COPY scripts ./scripts
COPY src ./src
COPY profiles ./profiles
COPY contracts ./contracts

RUN pnpm build && pnpm build:bundle && pnpm prune --prod

FROM node:24-bookworm-slim AS runtime

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    git \
    ripgrep \
  && rm -rf /var/lib/apt/lists/*

RUN useradd --create-home --uid 1000 --shell /bin/bash agent || true

WORKDIR /app

COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/profiles ./profiles
COPY --from=builder /app/contracts ./contracts

RUN mkdir -p /workspace && chown -R 1000:1000 /app /workspace

USER 1000:1000

ENV NODE_ENV=production
ENTRYPOINT ["node", "/app/dist/runtime/entrypoint.js"]
