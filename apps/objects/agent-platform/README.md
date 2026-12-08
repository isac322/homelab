# Homelab Agent Platform

Temporal-orchestrated Coding Agent platform for **haechibot** (PR reviewer) and **bulgasaribot** (issue lifecycle). Execution runs via native **Codex CLI (`@openai/codex-sdk`)** configured declaratively through `/etc/codex/` (`config.toml`, `managed_config.toml`, `requirements.toml`, `AGENTS.md`, skills, and CodeGraph MCP).

## Architecture Summary

- **Control Plane (`agent-control`)**: Temporal (`cnpg-temporal`), `temporal-ui`, `agent-webhook` (`@octokit/webhooks` receiver exposed via `agent-webhook.bhyoo.com` for both `/webhooks/github` and `/webhooks/github/bulgasaribot`), and `control-worker` (live GitHub review & `issue-agent/review` commit status publisher for `haechibot`, plus S3 bundle/visual staging consumer, git mirror push, PR upsert, labels, and GHSA publisher for `bulgasaribot`).
- **Sandbox Execution (`agent-sandbox`)**: `haechibot-worker` maintains per-repo bare mirrors and reusable worktree slots with incremental `codegraph sync`, runs 2-tier Codex CLI reviews (`/etc/codex/pr-review.md`, `fast` `medium` vs risk-triggered `deep` `high` + CodeGraph) directly against the configured model API (via `MODEL_BASE_URL` and `MODEL_API_KEY`, stripped from agent subshells by `managed_config.toml`), isolated per-run `CODEX_HOME` (`trust_level = "untrusted"` for PR checkouts), allowlisted child-process env (`GH_CONFIG_DIR` read-only token only), and connects directly to `temporal:7233` behind a Cilium L7 gRPC allowlist (`agent-sandbox-egress` `CiliumNetworkPolicy`).
- **Builder Execution (`agent-builder`)**: `bulgasaribot-worker` with privileged `dockerd` sidecar (`agent-platform-dockerd`, `issue-agent-authz`, `issue-agent-chown-sweep`, `/dev/dri`) runs persistent per-issue worktrees and hybrid resumed `$CODEX_HOME` sessions (`/etc/codex/skills/`) for triage/implement/followup/pr_repair, uploading git bundles and visual evidence via presigned VersityGW PUT URLs behind `agent-builder-egress` L7 gRPC/HTTP allowlists.
- **Workflows (`src/workflows/`)**: Durable per-PR (`prReviewWorkflow`) and per-issue (`issueLifecycleWorkflow`, `bulgasariMaintenanceWorkflow`) entity workflows with push debouncing, immediate `CancellationScope` abort on new commits, `patch-id` clean carryover, and exponential publish retry.
- **Policy (`src/context-pack/r2-policy.ts`)**: Deterministic R2+ review verdict policy (blocking P0/P1, `[Late-spotted R1 P1]` advisory demotion for P1s outside incremental PR diff, maintainer-verified thread waive, R3+ `@project_owner` escalation).

## Local Verification Commands

```sh
pnpm --dir apps/objects/agent-platform install
pnpm --dir apps/objects/agent-platform typecheck
pnpm --dir apps/objects/agent-platform build
pnpm --dir apps/objects/agent-platform build:bundle
pnpm --dir apps/objects/agent-platform test
```
