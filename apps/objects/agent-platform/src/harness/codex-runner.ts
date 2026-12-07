import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Codex, type SandboxMode, type ThreadEvent } from '@openai/codex-sdk';
import { z } from 'zod';
import type { RepoProfile } from '../config/profiles.js';
import {
  ReviewFindingSchema,
  ThreadActionSchema,
  type IncrementalDiffScope,
} from '../context-pack/r2-policy.js';
import type { ReviewReasoningEffort, ReviewTier } from '../context-pack/review-tier.js';
import type {
  MentionEvent,
  PrReviewThreadSummary,
  ReviewThreadCommentSummary,
  ThreadlessFindingRef,
} from '../workflows/types.js';
import {
  type BulgasariRunMode,
  CODEX_IMPLEMENT_OUTPUT_SCHEMA,
  CODEX_TRIAGE_OUTPUT_SCHEMA,
  type ImplementResultPayload,
  type TriageResultPayload,
  buildBulgasariCorrectionPrompt,
  buildBulgasariTaskPrompt,
  validateAndNormalizeImplementResult,
  validateAndNormalizeTriageResult,
} from '../bulgasari/contracts.js';
export { CODEX_IMPLEMENT_OUTPUT_SCHEMA, CODEX_TRIAGE_OUTPUT_SCHEMA };
import type { ManualPrSignal, PrFindingsSnapshot } from '../bulgasari/workflow-utils.js';

const execFileAsync = promisify(execFile);

export const CodexPrReviewOutputSchema = z.object({
  summary: z.string().min(1),
  reviewBody: z.string(),
  findings: z.array(ReviewFindingSchema),
  threadActions: z.array(ThreadActionSchema).default([]),
});

export type CodexPrReviewOutput = z.infer<typeof CodexPrReviewOutputSchema>;

export const CODEX_PR_REVIEW_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'reviewBody', 'findings', 'threadActions'],
  properties: {
    summary: { type: 'string' },
    reviewBody: { type: 'string' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'id',
          'lens',
          'severity',
          'path',
          'line',
          'side',
          'title',
          'evidence',
          'suggestion',
          'linkedThreadId',
        ],
        properties: {
          id: { type: 'string' },
          lens: { type: 'string' },
          severity: { type: 'string', enum: ['P0', 'P1', 'P2', 'P3'] },
          path: { type: ['string', 'null'] },
          line: { type: ['integer', 'null'] },
          side: { type: 'string', enum: ['RIGHT', 'LEFT'] },
          title: { type: 'string' },
          evidence: { type: 'string' },
          suggestion: { type: 'string' },
          linkedThreadId: { type: ['string', 'null'] },
        },
      },
    },
    threadActions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['threadId', 'action', 'replyBody', 'resolve'],
        properties: {
          threadId: { type: 'string' },
          action: {
            type: 'string',
            enum: ['resolved_by_fix', 'withdraw', 'waive', 'keep_open'],
          },
          replyBody: { type: 'string' },
          resolve: { type: 'boolean' },
        },
      },
    },
  },
} as const;

export const IssueTaskModeSchema = z.enum(['triage', 'implement', 'pr_repair']);
export type IssueTaskMode = z.infer<typeof IssueTaskModeSchema>;

export const CodingRunResultSchema = z.object({
  engine: z.literal('codex-sdk').default('codex-sdk'),
  mode: IssueTaskModeSchema,
  securityAdvisory: z.boolean().default(false),
  triageOutcome: z
    .enum([
      'reproduced',
      'not_reproduced',
      'needs_info',
      'duplicate',
      'intended_behavior',
      'needs_structural_approval',
    ])
    .nullable()
    .optional(),
  summary: z.string().min(1),
  changedFiles: z.array(z.string()).default([]),
  checksExecuted: z
    .array(
      z.object({
        command: z.string(),
        exitCode: z.number().int(),
      }),
    )
    .default([]),
  passedAllChecks: z.boolean(),
});

export type CodingRunResult = z.infer<typeof CodingRunResultSchema>;

export const CODEX_ISSUE_TASK_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['securityAdvisory', 'triageOutcome', 'summary', 'checksExecuted', 'passedAllChecks'],
  properties: {
    securityAdvisory: { type: 'boolean' },
    triageOutcome: {
      type: ['string', 'null'],
      enum: [
        'reproduced',
        'not_reproduced',
        'needs_info',
        'duplicate',
        'intended_behavior',
        'needs_structural_approval',
        null,
      ],
    },
    summary: { type: 'string' },
    checksExecuted: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['command', 'exitCode'],
        properties: {
          command: { type: 'string' },
          exitCode: { type: 'integer' },
        },
      },
    },
    passedAllChecks: { type: 'boolean' },
  },
} as const;

export type CodexFactory = (
  env: Record<string, string>,
) => Pick<Codex, 'startThread' | 'resumeThread'>;

async function copyIfExists(src: string, dest: string): Promise<string | null> {
  try {
    const content = await fs.readFile(src, 'utf8');
    await fs.writeFile(dest, content, { mode: 0o600 });
    return content;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

const CODEGRAPH_MCP_CONFIG_BLOCK = `
[mcp_servers.codegraph]
command = "/usr/local/bin/codegraph"
args = ["serve", "--mcp"]
startup_timeout_sec = 30
default_tools_approval_mode = "approve"
env_vars = ["CODEGRAPH_NO_DOWNLOAD"]

[mcp_servers.codegraph.env]
CODEGRAPH_MCP_TOOLS = "search,callers,callees,impact,node,explore"
`;

/**
 * Injects or updates top-level `experimental_realtime_ws_base_url` and `[model_providers.model-api]`
 * `base_url` / `model_catalog_url` (never leaking into `[model_providers.model-api.*]` subtables)
 * when `MODEL_BASE_URL` is provided.
 */
export function applyModelBaseUrl(baseConfig: string, modelBaseUrl?: string): string {
  const trimmed = modelBaseUrl?.trim();
  if (!trimmed) {
    return baseConfig;
  }
  const normalized = trimmed.replace(/\/+$/, '');
  const realtimeLine = `experimental_realtime_ws_base_url = ${JSON.stringify(`${normalized}/realtime`)}`;
  const baseUrlLine = `base_url = ${JSON.stringify(normalized)}`;
  const catalogUrlLine = `model_catalog_url = ${JSON.stringify(`${normalized}/models`)}`;

  const lines = baseConfig.split('\n');
  const firstTableIdx = lines.findIndex((line) => /^\s*\[/.test(line));
  const topEndIdx = firstTableIdx === -1 ? lines.length : firstTableIdx;
  let hasRealtimeUrl = false;
  let modelProviderIdx = -1;
  for (let i = 0; i < topEndIdx; i += 1) {
    const line = lines[i] ?? '';
    if (/^\s*experimental_realtime_ws_base_url\s*=/.test(line)) {
      lines[i] = realtimeLine;
      hasRealtimeUrl = true;
    } else if (modelProviderIdx === -1 && /^\s*model_provider\s*=/.test(line)) {
      modelProviderIdx = i;
    }
  }
  if (!hasRealtimeUrl) {
    lines.splice(modelProviderIdx === -1 ? 0 : modelProviderIdx + 1, 0, realtimeLine);
  }

  const headerIdx = lines.findIndex((line) =>
    /^\s*\[model_providers\.model-api\]\s*(?:#.*)?$/.test(line),
  );
  if (headerIdx === -1) {
    const joined = lines.join('\n');
    const suffix = joined.endsWith('\n') || joined === '' ? '' : '\n';
    return `${joined}${suffix}\n[model_providers.model-api]\nname = "OpenAI"\n${baseUrlLine}\n${catalogUrlLine}\nenv_key = "MODEL_API_KEY"\nwire_api = "responses"\nsupports_websockets = true\n`;
  }

  let endIdx = lines.length;
  for (let i = headerIdx + 1; i < lines.length; i += 1) {
    if (/^\s*\[/.test(lines[i] ?? '')) {
      endIdx = i;
      break;
    }
  }

  let hasBaseUrl = false;
  let hasCatalogUrl = false;
  for (let i = headerIdx + 1; i < endIdx; i += 1) {
    const line = lines[i] ?? '';
    if (/^\s*base_url\s*=/.test(line)) {
      lines[i] = baseUrlLine;
      hasBaseUrl = true;
    } else if (/^\s*model_catalog_url\s*=/.test(line)) {
      lines[i] = catalogUrlLine;
      hasCatalogUrl = true;
    }
  }

  const inserts: string[] = [];
  if (!hasBaseUrl) inserts.push(baseUrlLine);
  if (!hasCatalogUrl) inserts.push(catalogUrlLine);
  if (inserts.length > 0) {
    lines.splice(headerIdx + 1, 0, ...inserts);
  }

  return lines.join('\n');
}

/**
 * Prepares an ephemeral per-run CODEX_HOME containing system AGENTS.md and config.toml
 * with the checked-out PR worktree explicitly pinned as `trust_level = "untrusted"`.
 * Injects `[mcp_servers.codegraph]` only when requested (`deep` review tier or issue tasks).
 */
export async function prepareIsolatedCodexHome(params: {
  baseDir: string;
  repoRoot: string;
  persistentDir?: string;
  etcCodexDir?: string;
  enableCodeGraph?: boolean;
  modelBaseUrl?: string;
  serviceTier?: string;
}): Promise<string> {
  const etcDir = params.etcCodexDir ?? process.env.ETC_CODEX_DIR ?? '/etc/codex';
  let codexHome: string;
  if (params.persistentDir) {
    codexHome = params.persistentDir;
    await fs.mkdir(codexHome, { recursive: true, mode: 0o700 });
  } else {
    await fs.mkdir(params.baseDir, { recursive: true });
    codexHome = await fs.mkdtemp(path.join(params.baseDir, 'codex-home-'));
  }
  await fs.chmod(codexHome, 0o700);

  await copyIfExists(path.join(etcDir, 'AGENTS.md'), path.join(codexHome, 'AGENTS.md'));

  let baseConfig = '';
  try {
    baseConfig = await fs.readFile(path.join(etcDir, 'config.toml'), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }

  let configuredBase = applyModelBaseUrl(baseConfig, params.modelBaseUrl);
  const serviceTier = (params.serviceTier ?? process.env.CODEX_SERVICE_TIER ?? 'fast').trim();
  if (serviceTier) {
    const tierLine = `service_tier = ${JSON.stringify(serviceTier)}`;
    if (/^\s*service_tier\s*=.*$/m.test(configuredBase)) {
      configuredBase = configuredBase.replace(/^\s*service_tier\s*=.*$/m, tierLine);
    } else {
      configuredBase = `${tierLine}\n${configuredBase}`;
    }
  }
  const codegraphBlock = params.enableCodeGraph ? CODEGRAPH_MCP_CONFIG_BLOCK : '';
  const trustBlock = `\n[projects.${JSON.stringify(params.repoRoot)}]\ntrust_level = "untrusted"\n`;
  await fs.writeFile(
    path.join(codexHome, 'config.toml'),
    `${configuredBase}${codegraphBlock}${trustBlock}`,
    { mode: 0o600 },
  );

  return codexHome;
}

const BUILDER_PASSTHROUGH_ENV_KEYS = [
  'DOCKER_HOST',
  'GIT_CONFIG_SYSTEM',
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
  'ISSUE_AGENT_CHECKOUTS',
  'CARGO_HOME',
  'RUSTUP_HOME',
  'RUSTC_WRAPPER',
  'CARGO_BUILD_JOBS',
  'GOMAXPROCS',
  'SCCACHE_DIR',
  'SCCACHE_CACHE_SIZE',
  'CMAKE_C_COMPILER_LAUNCHER',
  'CMAKE_CXX_COMPILER_LAUNCHER',
  'YARN_VERSION',
] as const;

/**
 * Constructs a minimal allowlisted environment for the spawned Codex process so cluster
 * secrets (S3 keys, Hindsight tokens, webhook secrets) never enter child process env.
 */
export function buildCodexProcessEnv(params: {
  codexHome: string;
  homeDir: string;
  ghConfigDir?: string;
  modelApiKey?: string;
  includeBuilderEnv?: boolean;
}): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    HOME: params.homeDir,
    CODEX_HOME: params.codexHome,
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    GIT_TERMINAL_PROMPT: '0',
    CODEGRAPH_NO_DOWNLOAD: '1',
    LANG: 'C.UTF-8',
    TMPDIR: process.env.TMPDIR ?? '/tmp',
    SHELL: '/bin/bash',
    TERM: process.env.TERM ?? 'xterm-256color',
  };
  if (params.ghConfigDir) {
    env.GH_CONFIG_DIR = params.ghConfigDir;
  }
  if (params.includeBuilderEnv) {
    for (const key of BUILDER_PASSTHROUGH_ENV_KEYS) {
      const val = process.env[key];
      if (val !== undefined && val !== '') {
        env[key] = val;
      }
    }
  }
  const trimmedKey = params.modelApiKey?.trim();
  if (trimmedKey) {
    env.MODEL_API_KEY = trimmedKey;
  }
  return env;
}

export interface StreamedTurnTelemetry {
  finalText: string;
  threadId: string | null;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  eventLogs: string[];
}

async function consumeStreamedTurnWithTelemetry(
  events: AsyncGenerator<ThreadEvent>,
  onProgress?: (eventType: string) => void,
): Promise<StreamedTurnTelemetry> {
  let finalText = '';
  let threadId: string | null = null;
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  const eventLogs: string[] = [];

  for await (const event of events) {
    onProgress?.(event.type);
    if (eventLogs.length < 2000) {
      eventLogs.push(JSON.stringify(event));
    }
    if (event.type === 'thread.started') {
      threadId = event.thread_id;
    } else if (event.type === 'item.completed' && event.item.type === 'agent_message') {
      finalText = event.item.text;
    } else if (event.type === 'turn.completed') {
      inputTokens = event.usage.input_tokens;
      cachedInputTokens = event.usage.cached_input_tokens;
      outputTokens = event.usage.output_tokens;
    } else if (event.type === 'turn.failed') {
      throw new Error(`Codex turn failed: ${event.error.message}`);
    } else if (event.type === 'error') {
      throw new Error(`Codex stream error: ${event.message}`);
    }
  }
  if (!finalText) {
    throw new Error('Codex turn completed without an agent_message output.');
  }
  return { finalText, threadId, inputTokens, cachedInputTokens, outputTokens, eventLogs };
}

async function consumeStreamedTurn(
  events: AsyncGenerator<ThreadEvent>,
  onProgress?: (eventType: string) => void,
): Promise<string> {
  const res = await consumeStreamedTurnWithTelemetry(events, onProgress);
  return res.finalText;
}

function formatThreadMemorySection(options: {
  threads?: PrReviewThreadSummary[];
  threadlessFindings?: ThreadlessFindingRef[];
  recentIssueComments?: ReviewThreadCommentSummary[];
  mentions?: MentionEvent[];
}): string[] {
  const lines: string[] = [];
  const threads = options.threads ?? [];
  const openThreads = threads.filter((t) => !t.isResolved);
  const resolvedThreads = threads.filter((t) => t.isResolved);

  if (options.mentions && options.mentions.length > 0) {
    lines.push('Explicit @haechibot mention(s) triggering this run:');
    for (const m of options.mentions) {
      lines.push(`- Comment #${m.commentId} by ${m.author}: ${m.body}`);
    }
    lines.push('');
  }

  if (openThreads.length > 0) {
    lines.push('Open GitHub reviewThreads (return a matching entry in `threadActions` for each):');
    for (const t of openThreads) {
      lines.push(
        `- threadId=${t.threadId} | ${t.path ?? '(pr)'}:${t.line ?? 0} (${t.side}) | severity=${t.severity} | blocking=${t.isBlocking} | outdated=${t.isOutdated} | maintainerParticipated=${t.maintainerParticipated} | unansweredHumanReply=${t.hasUnansweredHumanReply} | fp=${t.fingerprint}`,
      );
      for (const c of t.comments) {
        lines.push(`  [${c.role}] ${c.author}: ${c.body.replace(/\n+/g, ' ')}`);
      }
    }
    lines.push('');
  }

  if (resolvedThreads.length > 0) {
    lines.push('Previously resolved/waived threads (do NOT re-open unless a new change reintroduces a P0):');
    for (const t of resolvedThreads) {
      lines.push(
        `- threadId=${t.threadId} | ${t.path ?? '(pr)'}:${t.line ?? 0} | severity=${t.severity} | resolvedBy=${t.resolvedBy ?? 'unknown'} | fp=${t.fingerprint}`,
      );
    }
    lines.push('');
  }

  if (options.threadlessFindings && options.threadlessFindings.length > 0) {
    lines.push('Prior review-body findings (no inline thread):');
    for (const tf of options.threadlessFindings) {
      lines.push(`- [${tf.severity}] id=${tf.id} fp=${tf.fingerprint}: ${tf.summaryLine}`);
    }
    lines.push('');
  }

  if (options.recentIssueComments && options.recentIssueComments.length > 0) {
    lines.push('Recent top-level PR comments:');
    for (const c of options.recentIssueComments) {
      lines.push(`- [${c.role}] ${c.author}: ${c.body.replace(/\n+/g, ' ')}`);
    }
    lines.push('');
  }

  return lines;
}

export interface RunCodexPrReviewOptions {
  repo: string;
  prNumber: number;
  baseRef: string;
  baseSha: string;
  headSha: string;
  round: number;
  profile: RepoProfile;
  repoRoot: string;
  reviewTier?: ReviewTier;
  reasoningEffort?: ReviewReasoningEffort;
  enableCodeGraph?: boolean;
  tierTriggers?: string[];
  lastReviewedSha?: string;
  mentions?: MentionEvent[];
  threads?: PrReviewThreadSummary[];
  threadlessFindings?: ThreadlessFindingRef[];
  recentIssueComments?: ReviewThreadCommentSummary[];
  incrementalScope?: IncrementalDiffScope;
  codexBaseDir?: string;
  homeDir?: string;
  ghConfigDir?: string;
  etcCodexDir?: string;
  modelBaseUrl?: string;
  modelApiKey?: string;
  signal?: AbortSignal;
  onProgress?: (eventType: string) => void;
  codexFactory?: CodexFactory;
}

export async function runCodexPrReview(
  options: RunCodexPrReviewOptions,
): Promise<CodexPrReviewOutput> {
  const reviewTier = options.reviewTier ?? 'fast';
  const reasoningEffort = options.reasoningEffort ?? (reviewTier === 'deep' ? 'high' : 'medium');
  const enableCodeGraph = options.enableCodeGraph ?? reviewTier === 'deep';

  const homeDir = options.homeDir ?? process.env.HOME ?? os.tmpdir();
  const baseDir = options.codexBaseDir ?? os.tmpdir();
  await fs.mkdir(homeDir, { recursive: true });
  const codexHome = await prepareIsolatedCodexHome({
    baseDir,
    repoRoot: options.repoRoot,
    etcCodexDir: options.etcCodexDir,
    enableCodeGraph,
    modelBaseUrl: options.modelBaseUrl ?? process.env.MODEL_BASE_URL,
  });

  const env = buildCodexProcessEnv({
    codexHome,
    homeDir,
    ghConfigDir: options.ghConfigDir ?? process.env.GH_CONFIG_DIR,
    modelApiKey: options.modelApiKey ?? process.env.MODEL_API_KEY,
  });

  try {
    const model = process.env.CODEX_MODEL ?? 'gpt-6.2-sol';
    const codex = options.codexFactory
      ? options.codexFactory(env)
      : new Codex({ env });

    const sandboxMode =
      (process.env.CODEX_SANDBOX_MODE as SandboxMode | undefined) ?? 'danger-full-access';

    const thread = codex.startThread({
      model,
      modelReasoningEffort: reasoningEffort,
      workingDirectory: options.repoRoot,
      sandboxMode,
      approvalPolicy: 'never',
      webSearchMode: 'live',
      networkAccessEnabled: true,
    });

    const tierGuidance =
      reviewTier === 'deep'
        ? `Review tier: deep (triggers: ${options.tierTriggers?.join(', ') || 'explicit'}). Pre-synced CodeGraph MCP is enabled; apply targeted verification and optional subagents (max 2) only for complex hypotheses.`
        : 'Review tier: fast. Complete this review in a single pass with zero subagents.';

    const incScope = options.incrementalScope;
    let roundGuidance: string;
    if (options.round > 1 && options.lastReviewedSha && incScope?.available) {
      const filesList = incScope.changedFiles.length > 0 ? incScope.changedFiles.join(', ') : '(none)';
      roundGuidance = [
        `Round ${options.round} incremental context: previous reviewed SHA ${options.lastReviewedSha} -> current head ${options.headSha}.`,
        `PR-unique incremental files changed: ${filesList}.`,
        'Use `git diff` on those incremental changes as your entry point, while inspecting callers and earlier PR changes in the checked-out worktree to catch cross-commit interactions.',
        'Do NOT raise new P1 blocking findings on untouched Round 1 code unless the new incremental change triggers them or the defect is a true P0 (critical security/data-loss/outage).',
      ].join(' ');
    } else if (options.round > 1 && options.lastReviewedSha) {
      roundGuidance = `Round ${options.round} review (previous SHA ${options.lastReviewedSha} was rebased/merged cleanly onto base): inspect full PR diff \`git diff ${options.baseSha}...${options.headSha}\` against \`origin/${options.baseRef}\`.`;
    } else {
      roundGuidance = `Round 1 initial review: inspect full PR diff \`git diff ${options.baseSha}...${options.headSha}\`.`;
    }

    const memoryLines = formatThreadMemorySection({
      threads: options.threads,
      threadlessFindings: options.threadlessFindings,
      recentIssueComments: options.recentIssueComments,
      mentions: options.mentions,
    });

    const prompt = [
      `Review pull request #${options.prNumber} in ${options.repo} (Round ${options.round}, project owner: ${options.profile.projectOwner}).`,
      `Base branch: ${options.baseRef} (${options.baseSha}), PR head SHA: ${options.headSha}.`,
      roundGuidance,
      tierGuidance,
      `Follow /etc/codex/pr-review.md, discovering repository conventions strictly from \`origin/${options.baseRef}\` (\`AGENTS.md\`, \`CLAUDE.md\`, \`**/AGENTS.md\`).`,
      'Platform sandbox rule: do NOT run repository test suites, full builds, linters, typecheckers, or Docker builds (CI owns those checks); use read-only git/rg, CodeGraph (when enabled), and short self-contained math/parsing checks only.',
      'Only P0 and P1 findings block merge; classify P2/P3 as advisory. Return valid JSON matching outputSchema.',
      ...(memoryLines.length > 0 ? ['', ...memoryLines] : []),
    ].join('\n');

    const { events } = await thread.runStreamed(prompt, {
      outputSchema: CODEX_PR_REVIEW_OUTPUT_SCHEMA,
      signal: options.signal,
    });

    const finalText = await consumeStreamedTurn(events, options.onProgress);
    const rawParsed = JSON.parse(finalText) as Record<string, unknown>;
    if (Array.isArray(rawParsed.findings)) {
      rawParsed.findings = rawParsed.findings.map((f) => {
        if (!f || typeof f !== 'object') return f;
        const item = { ...(f as Record<string, unknown>) };
        if (typeof item.path === 'string' && item.path.trim() === '') item.path = null;
        if (typeof item.linkedThreadId === 'string' && item.linkedThreadId.trim() === '') {
          item.linkedThreadId = null;
        }
        if (typeof item.line === 'number' && (!Number.isInteger(item.line) || item.line <= 0)) {
          item.line = null;
        }
        return item;
      });
    }
    return CodexPrReviewOutputSchema.parse(rawParsed);
  } finally {
    await fs.rm(codexHome, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface RunCodexIssueTaskOptions {
  issueNumber: number;
  title: string;
  body: string;
  mode: IssueTaskMode;
  profile: RepoProfile;
  repoRoot: string;
  codexBaseDir?: string;
  homeDir?: string;
  ghConfigDir?: string;
  etcCodexDir?: string;
  modelBaseUrl?: string;
  modelApiKey?: string;
  signal?: AbortSignal;
  onProgress?: (eventType: string) => void;
  codexFactory?: CodexFactory;
}

export async function runCodexIssueTask(
  options: RunCodexIssueTaskOptions,
): Promise<CodingRunResult> {
  const homeDir = options.homeDir ?? process.env.HOME ?? os.tmpdir();
  const baseDir = options.codexBaseDir ?? os.tmpdir();
  await fs.mkdir(homeDir, { recursive: true });
  const codexHome = await prepareIsolatedCodexHome({
    baseDir,
    repoRoot: options.repoRoot,
    etcCodexDir: options.etcCodexDir,
    enableCodeGraph: true,
    modelBaseUrl: options.modelBaseUrl ?? process.env.MODEL_BASE_URL,
  });

  const env = buildCodexProcessEnv({
    codexHome,
    homeDir,
    ghConfigDir: options.ghConfigDir ?? process.env.GH_CONFIG_DIR,
    modelApiKey: options.modelApiKey ?? process.env.MODEL_API_KEY,
  });

  try {
    const model = process.env.CODEX_MODEL ?? 'gpt-6.2-sol';
    const codex = options.codexFactory
      ? options.codexFactory(env)
      : new Codex({ env });

    const sandboxMode =
      (process.env.CODEX_SANDBOX_MODE as SandboxMode | undefined) ?? 'danger-full-access';

    const thread = codex.startThread({
      model,
      modelReasoningEffort: 'high',
      workingDirectory: options.repoRoot,
      sandboxMode,
      approvalPolicy: 'never',
      webSearchMode: 'live',
      networkAccessEnabled: true,
    });

    const prompt = [
      `Handle GitHub issue #${options.issueNumber} in ${options.profile.repo} (mode: ${options.mode}, project owner: ${options.profile.projectOwner}).`,
      `Title: ${options.title}`,
      '',
      options.body,
      '',
      'Follow repository conventions from AGENTS.md / CLAUDE.md inside the repository root.',
    ].join('\n');

    const { events } = await thread.runStreamed(prompt, {
      outputSchema: CODEX_ISSUE_TASK_OUTPUT_SCHEMA,
      signal: options.signal,
    });

    const finalText = await consumeStreamedTurn(events, options.onProgress);
    const parsed = JSON.parse(finalText) as {
      securityAdvisory?: boolean;
      triageOutcome?: CodingRunResult['triageOutcome'];
      summary?: string;
      checksExecuted?: Array<{ command: string; exitCode: number }>;
      passedAllChecks?: boolean;
    };

    let gitChanged: string[] = [];
    try {
      const { stdout } = await execFileAsync('git', ['diff', '--name-only'], {
        cwd: options.repoRoot,
      });
      gitChanged = stdout
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
    } catch {
      gitChanged = [];
    }

    return CodingRunResultSchema.parse({
      engine: 'codex-sdk',
      mode: options.mode,
      securityAdvisory: parsed.securityAdvisory ?? false,
      triageOutcome: parsed.triageOutcome ?? null,
      summary: parsed.summary ?? 'Codex issue task completed.',
      changedFiles: gitChanged,
      checksExecuted: parsed.checksExecuted ?? [],
      passedAllChecks: parsed.passedAllChecks ?? false,
    });
  } finally {
    await fs.rm(codexHome, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface RunBulgasariCodexTaskOptions {
  runId: string;
  repo: string;
  issueNumber: number;
  prNumber?: number | null;
  branchName?: string | null;
  defaultBranch: string;
  mode: BulgasariRunMode;
  title: string;
  body: string;
  actor: string;
  actorTrusted: boolean;
  profile: RepoProfile;
  repoRoot: string;
  persistentCodexHome: string;
  resumeThreadId?: string | null;
  priorTurnCount?: number;
  priorLastTurnAtMs?: number | null;
  priorLastInputTokens?: number | null;
  priorSummaryHandoff?: string | null;
  implementationBrief?: string | null;
  prFindings?: PrFindingsSnapshot | null;
  manualSignal?: ManualPrSignal | null;
  deadlineUtcIso?: string;
  lostTurnRetry?: boolean;
  homeDir?: string;
  ghConfigDir?: string;
  etcCodexDir?: string;
  modelBaseUrl?: string;
  modelApiKey?: string;
  signal?: AbortSignal;
  onProgress?: (eventType: string) => void;
  codexFactory?: CodexFactory;
}

export interface BulgasariCodexTaskOutcome {
  mode: BulgasariRunMode;
  triageResult?: TriageResultPayload;
  implementResult?: ImplementResultPayload;
  codexThreadId: string | null;
  turnCount: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  resumed: boolean;
  eventLogs: string[];
}

export async function runBulgasariCodexTask(
  options: RunBulgasariCodexTaskOptions,
): Promise<BulgasariCodexTaskOutcome> {
  const homeDir = options.homeDir ?? process.env.HOME ?? os.tmpdir();
  await fs.mkdir(homeDir, { recursive: true });
  const codexHome = await prepareIsolatedCodexHome({
    baseDir: path.dirname(options.persistentCodexHome),
    persistentDir: options.persistentCodexHome,
    repoRoot: options.repoRoot,
    etcCodexDir: options.etcCodexDir,
    enableCodeGraph: true,
    modelBaseUrl: options.modelBaseUrl ?? process.env.MODEL_BASE_URL,
  });

  const env = buildCodexProcessEnv({
    codexHome,
    homeDir,
    ghConfigDir: options.ghConfigDir ?? process.env.GH_CONFIG_DIR,
    modelApiKey: options.modelApiKey ?? process.env.MODEL_API_KEY,
    includeBuilderEnv: true,
  });

  const model = process.env.CODEX_MODEL ?? 'gpt-6.2-sol';
  const codex = options.codexFactory ? options.codexFactory(env) : new Codex({ env });
  const sandboxMode =
    (process.env.CODEX_SANDBOX_MODE as SandboxMode | undefined) ?? 'danger-full-access';

  const threadOpts = {
    model,
    modelReasoningEffort: 'high' as const,
    workingDirectory: options.repoRoot,
    sandboxMode,
    approvalPolicy: 'never' as const,
    webSearchMode: 'live' as const,
    networkAccessEnabled: true,
  };

  const canAttemptResume =
    Boolean(options.resumeThreadId) &&
    (options.priorTurnCount ?? 0) < 4 &&
    (options.priorLastTurnAtMs == null || Date.now() - options.priorLastTurnAtMs < 24 * 3600_000) &&
    (options.priorLastInputTokens == null || options.priorLastInputTokens < 4_000_000);

  let thread: ReturnType<typeof codex.startThread>;
  let resumed = false;
  if (canAttemptResume && options.resumeThreadId) {
    try {
      thread = codex.resumeThread(options.resumeThreadId, threadOpts);
      resumed = true;
    } catch {
      thread = codex.startThread(threadOpts);
    }
  } else {
    thread = codex.startThread(threadOpts);
  }

  const outputSchema =
    options.mode === 'triage' ? CODEX_TRIAGE_OUTPUT_SCHEMA : CODEX_IMPLEMENT_OUTPUT_SCHEMA;

  const prompt = buildBulgasariTaskPrompt({
    runId: options.runId,
    repo: options.repo,
    issueNumber: options.issueNumber,
    prNumber: options.prNumber,
    branchName: options.branchName,
    defaultBranch: options.defaultBranch,
    mode: options.mode,
    title: options.title,
    body: options.body,
    actor: options.actor,
    actorTrusted: options.actorTrusted,
    visualPaths: options.profile.visualPaths,
    implementationBrief: options.implementationBrief,
    prFindings: options.prFindings,
    manualSignal: options.manualSignal,
    deadlineUtcIso: options.deadlineUtcIso,
    lostTurnRetry: options.lostTurnRetry,
    priorSummaryHandoff: !resumed ? options.priorSummaryHandoff : null,
  });

  const runWithFallback = async (initialPrompt: string): Promise<StreamedTurnTelemetry> => {
    try {
      const { events } = await thread.runStreamed(initialPrompt, {
        outputSchema,
        signal: options.signal,
      });
      return await consumeStreamedTurnWithTelemetry(events, options.onProgress);
    } catch (err) {
      if (resumed && !options.signal?.aborted) {
        // Fallback to fresh thread if remote/local resume failed.
        resumed = false;
        thread = codex.startThread(threadOpts);
        const freshPrompt = buildBulgasariTaskPrompt({
          runId: options.runId,
          repo: options.repo,
          issueNumber: options.issueNumber,
          prNumber: options.prNumber,
          branchName: options.branchName,
          defaultBranch: options.defaultBranch,
          mode: options.mode,
          title: options.title,
          body: options.body,
          actor: options.actor,
          actorTrusted: options.actorTrusted,
          visualPaths: options.profile.visualPaths,
          implementationBrief: options.implementationBrief,
          prFindings: options.prFindings,
          manualSignal: options.manualSignal,
          deadlineUtcIso: options.deadlineUtcIso,
          lostTurnRetry: options.lostTurnRetry,
          priorSummaryHandoff: options.priorSummaryHandoff,
        });
        const { events } = await thread.runStreamed(freshPrompt, {
          outputSchema,
          signal: options.signal,
        });
        return await consumeStreamedTurnWithTelemetry(events, options.onProgress);
      }
      throw err;
    }
  };

  let telemetry = await runWithFallback(prompt);
  let totalInput = telemetry.inputTokens;
  let totalCached = telemetry.cachedInputTokens;
  let totalOutput = telemetry.outputTokens;
  const allLogs = [...telemetry.eventLogs];

  const validateRaw = (rawText: string): TriageResultPayload | ImplementResultPayload => {
    const parsed = JSON.parse(rawText) as unknown;
    return options.mode === 'triage'
      ? validateAndNormalizeTriageResult(parsed)
      : validateAndNormalizeImplementResult(parsed, options.issueNumber);
  };

  let validated: TriageResultPayload | ImplementResultPayload;
  try {
    validated = validateRaw(telemetry.finalText);
  } catch (validationErr) {
    // 1 cheap in-thread schema correction turn (port of bridge.py _request_correction)
    const correctionPrompt = buildBulgasariCorrectionPrompt({
      runId: options.runId,
      mode: options.mode,
      validationError: (validationErr as Error).message,
    });
    const { events } = await thread.runStreamed(correctionPrompt, {
      outputSchema,
      signal: options.signal,
    });
    const correctionTelemetry = await consumeStreamedTurnWithTelemetry(events, options.onProgress);
    totalInput += correctionTelemetry.inputTokens;
    totalCached += correctionTelemetry.cachedInputTokens;
    totalOutput += correctionTelemetry.outputTokens;
    allLogs.push(...correctionTelemetry.eventLogs);
    telemetry = correctionTelemetry;
    validated = validateRaw(correctionTelemetry.finalText);
  }

  return {
    mode: options.mode,
    ...(options.mode === 'triage'
      ? { triageResult: validated as TriageResultPayload }
      : { implementResult: validated as ImplementResultPayload }),
    codexThreadId: telemetry.threadId ?? options.resumeThreadId ?? null,
    turnCount: resumed ? (options.priorTurnCount ?? 1) + 1 : 1,
    inputTokens: totalInput,
    cachedInputTokens: totalCached,
    outputTokens: totalOutput,
    resumed,
    eventLogs: allLogs,
  };
}
