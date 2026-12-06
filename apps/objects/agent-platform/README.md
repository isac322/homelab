# Homelab Agent Platform (Phase 0)

Temporal-orchestrated Coding Agent platform replacing legacy `n8n + HAPI + bridge.py` for **haechibot** (PR reviewer) and **bulgasaribot** (issue triage, implementation, PR repair).

## Approved Architecture Decisions (D1–D10)

| Decision | Selection | Key Implementation Point |
| :--- | :--- | :--- |
| **D1 (Models)** | Corrected Tiering | Core (`core_review`, `dependabot_d2`, `bulgasari`) = `gpt-6.2-sol` (`high`); Lightweight (`dependabot_d1`, `docs_convention_p3`, `r2_docs_prose`) = `gpt-6.2-sol` (`low`/`medium`, zero `astra`); `Post-Retain` = `gpt-6-luna` (`low`). |
| **D2 (Worker Token)** | Option A | 15m read-only GitHub Installation token mirrored to `haechibot-worker` (`macmini` `emptyDir: 43Gi`). |
| **D3 (Observability)** | Option A | `temporal-ui` + S3 JSONL CLI + concise GitHub comments (no Tempo/OTel collector). |
| **D4 (Webhook Fix)** | Option B | `pull_request_review_comment` `is_author` bypass fixed only in new `agent-gateway`. |
| **D5 (Temporal Init)** | Option A | `AUTO_SETUP=true` + `NUM_HISTORY_SHARDS=16` on initial bring-up; explicit upgrade Job later. |
| **D6 (R2+ Policy)** | Option A | R2+ untouched-line new P2 blocks bot PRs, emits `[Late-spotted R1 P2]` non-blocking on human PRs; P0/P1 always block; R3+ escalates to `@project_owner`. |
| **D7 (Cutover Gate)** | Option A | P0/P1 recall 100%, P2 >= 95%, FP <= 5%, 7–14 day live Shadow pass. |
| **D8 (Coding Harness)** | Option A | Unified `@openai/agents` (`SandboxAgentAdapter`) with `@openai/codex-sdk` (`CodexToolAdapter`) validated via Phase 0 bake-off. |
| **D9 (Repo Layout)** | Option A | Lives inside `homelab` monorepo (`apps/objects/agent-platform/`, `agent-control/`, `agent-sandbox/`, `values/cloudnative-pg/cluster-temporal.yaml`). |
| **D10 (Alerting)** | Option A | Existing Grafana Telegram alerts + GitHub `@project_owner` escalation mentions. |

## Directory Layout

- `src/config/`: D1 model policy (`models.ts`) and Zod-validated repo profiles (`profiles.ts`)
- `src/context-pack/`: Zero-LLM diff parser, `rg` caller table, `>64 KiB` S3 spillover, Dependabot D0/D1/D2 classifier, D6 R2+ verdict evaluator
- `src/harness/`: Dynamic repo tools (`read_files`, `rg_search`, `symbol_refs`, `git_inspect`, bounded `hindsight_recall`, lazy `run_isolated_probe`), `LocalDirLazySkillSource`, `model-proxy` provider, lens runner, and `SandboxAgentAdapter` / `CodexToolAdapter`
- `src/workflows/` & `src/activities/`: Temporal Entity Workflows (`prReviewWorkflow`, `issueLifecycleWorkflow`) with debouncing, `CancellationScope` abort, `continueAsNew`, and 20x idempotent publishing
- `src/benchmarks/`: Phase 0 offline/live replay (`haechi-replay.ts`), D8 bake-off (`bulgasari-bakeoff.ts`), and `gh` PR exporter (`export-fixtures.ts`)
- `profiles/`: Compact per-repo YAML profiles (`cc-lb`, `krema`, `kwin-mcp`, `pillar-csi`)
- `contracts/`: Slim English contracts (`haechibot-core.md`, `bulgasaribot-core.md`)

## Local Verification & Phase 0 Commands

```sh
pnpm --dir apps/objects/agent-platform install
pnpm --dir apps/objects/agent-platform typecheck
pnpm --dir apps/objects/agent-platform test
pnpm --dir apps/objects/agent-platform replay:haechi -- --fixture fixtures/haechi-sample
pnpm --dir apps/objects/agent-platform bakeoff:bulgasari -- --suite fixtures/bulgasari-bakeoff-template.json --dry-run
```

## Phase 1 Cutover Checklist (Not Applied in Phase 0)

1. Provision Vault/SSM secrets for GitHub App, Telegram, `temporal-pg`, and `temporal-ui` Basic Auth.
2. Add ArgoCD `Application` manifests under `argocd/apps/` after image build & secret readiness.
3. Mirror anonymized historical PR/issue corpus with `pnpm replay:haechi` + `pnpm bakeoff:bulgasari` against live `model-proxy` before Shadow deployment.
