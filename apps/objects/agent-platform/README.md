# Homelab Agent Platform

Temporal-orchestrated Coding Agent platform replacing legacy `n8n + HAPI + bridge.py` for **haechibot** (PR reviewer) and **bulgasaribot** (issue lifecycle). Execution runs via native **Codex CLI (`@openai/codex-sdk`)** configured declaratively through `/etc/codex/` (`config.toml`, `managed_config.toml`, `requirements.toml`, `AGENTS.md`, skills, and CodeGraph MCP).

## Architecture Summary

- **Control Plane (`agent-control`)**: Temporal (`cnpg-temporal`), `temporal-ui`, `temporal-sandbox-proxy` (gRPC Activity-only allowlist proxy), `hindsight-broker`, `control-worker`, and `agent-gateway`.
- **Sandbox Execution (`agent-sandbox`)**: `haechibot-worker` runs Codex CLI turns via `model-proxy` Caddy sidecar (`http://127.0.0.1:8317/backend-api/codex`), isolated per-run `CODEX_HOME` (`trust_level = "untrusted"` for PR checkouts), and allowlisted child-process env (`GH_CONFIG_DIR` read-only token only).
- **Workflows (`src/workflows/`)**: Durable per-PR (`prReviewWorkflow`) and per-issue (`issueLifecycleWorkflow`) entity workflows with push debouncing, immediate `CancellationScope` abort on new commits, `patch-id` clean carryover, and 20x exponential publish retry.
- **Policy (`src/context-pack/r2-policy.ts`)**: Decision D6 R2+ review verdict policy (blocking P0/P1, bot-PR untouched P2 blocking vs `[Late-spotted R1 P2]` non-blocking on human PRs, R3+ `@project_owner` escalation).

## Local Verification Commands

```sh
pnpm --dir apps/objects/agent-platform install
pnpm --dir apps/objects/agent-platform typecheck
pnpm --dir apps/objects/agent-platform build
pnpm --dir apps/objects/agent-platform build:bundle
pnpm --dir apps/objects/agent-platform test
```
