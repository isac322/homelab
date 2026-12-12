# Homelab Agent Platform

Temporal-orchestrated Coding Agent platform for **haechibot** (PR reviewer) and **bulgasaribot** (issue lifecycle). Execution runs via native **Codex CLI (`@openai/codex-sdk`)** configured declaratively through `/etc/codex/` (`config.toml`, `managed_config.toml`, `requirements.toml`, `AGENTS.md`, `playbooks/`, and CodeGraph MCP).

## Architecture Summary

- **Control Plane (`agent-control`)**: Temporal (`cnpg-temporal`), `temporal-ui`, `agent-webhook` (`@octokit/webhooks` receiver exposed via `agent-webhook.bhyoo.com` for both `/webhooks/github` and `/webhooks/github/bulgasaribot`), and `control-worker` (live GitHub review & `issue-agent/review` commit status publisher for `haechibot`, plus S3 bundle/visual staging consumer, git mirror push, PR upsert, labels, and GHSA publisher for `bulgasaribot`).
- **Sandbox Execution (`agent-sandbox`)**: `haechibot-worker` uses isolated per-PR Git directories cleaned on release, with optional `codegraph sync`, executes 2-tier Codex CLI reviews (`/etc/codex/playbooks/pr-review.md`, `fast` `medium` vs risk-triggered `deep` `high` + CodeGraph) against `MODEL_BASE_URL`/`MODEL_API_KEY` (allowlisted child env via `include_only` in `managed_config.toml`), isolated per-run `CODEX_HOME` (`trust_level = "untrusted"`), read-only `GH_CONFIG_DIR` token, and connects directly to `temporal:7233` behind a Cilium L7 gRPC allowlist (`agent-sandbox-egress` `CiliumNetworkPolicy`).
  - Set `REVIEW_GIT_CACHE_DIR` to a dedicated persistent directory to reuse Git objects between reviews. Each repository keeps one pack of up to 512 MiB. The worker verifies packs in fresh repositories with `git index-pack --strict`, then fetches the current base and PR refs. Checkout history remains available offline. Review workspaces, Git config, and authentication headers stay outside the cache.
  - The worker evicts least recently used packs above 6 GiB or 75% of volume capacity, whichever is smaller. Invalid packs fall back to a clean fetch. Use a single worker replica with a Recreate rollout.
- **Builder Execution (`agent-builder`)**: `bulgasaribot-worker` with privileged `dockerd` sidecar (`agent-platform-dockerd`, `issue-agent-authz`, `issue-agent-chown-sweep`, `/dev/dri`) runs persistent per-issue worktrees and hybrid resumed `$CODEX_HOME` sessions (`/etc/codex/playbooks/issue-{triage,implement}.md`) for triage/implement/followup/pr_repair, uploading git bundles and visual evidence via presigned VersityGW PUT URLs behind `agent-builder-egress` L7 gRPC/HTTP allowlists. Maintainers review and merge `merge_ready` PRs manually (no auto-merge).
- **Workflows (`src/workflows/`)**: Durable per-PR (`prReviewWorkflow`) and per-issue (`issueLifecycleWorkflow`, `bulgasariMaintenanceWorkflow`) entity workflows with push debouncing, immediate `CancellationScope` abort on new commits, `patch-id` clean carryover, declarative PR readiness classification (`src/core/readiness.ts`), and exponential publish retry.
- **Policy (`src/context-pack/r2-policy.ts`)**: Deterministic R2+ review verdict policy (blocking P0/P1, `[Late-spotted R1 P1]` advisory demotion for P1s outside incremental PR diff, maintainer-verified thread waive, R3+ `@project_owner` escalation).

## Local Verification Commands

```sh
pnpm --dir apps/objects/agent-platform install --frozen-lockfile
pnpm --dir apps/objects/agent-platform typecheck
pnpm --dir apps/objects/agent-platform typecheck:tests
pnpm --dir apps/objects/agent-platform build
pnpm --dir apps/objects/agent-platform build:bundle
pnpm --dir apps/objects/agent-platform test
```
