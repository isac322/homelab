import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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
  fenceUntrustedBlock,
  isProviderTransientError,
  toOpenAiStrictJsonSchema,
  validateAndNormalizeImplementResult,
  validateAndNormalizeTriageResult,
} from '../bulgasari/contracts.js';
import type { ManualPrSignal, PrFindingsSnapshot } from '../bulgasari/workflow-utils.js';

export const CodexPrReviewOutputSchema = z.object({
  summary: z.string().min(1),
  reviewBody: z.string(),
  findings: z.array(ReviewFindingSchema),
  threadActions: z.array(ThreadActionSchema).default([]),
});

export type CodexPrReviewOutput = z.infer<typeof CodexPrReviewOutputSchema>;

const CodexPrReviewOutputWireSchema = z
  .object({
    summary: z.string(),
    reviewBody: z.string(),
    findings: z.array(
      z
        .object({
          id: z.string(),
          lens: z.string(),
          severity: z.enum(['P0', 'P1', 'P2', 'P3']),
          path: z.string().nullable(),
          line: z.number().int().nullable(),
          side: z.enum(['RIGHT', 'LEFT']),
          title: z.string(),
          evidence: z.string(),
          suggestion: z.string(),
          linkedThreadId: z.string().nullable(),
        })
        .strict(),
    ),
    threadActions: z
      .array(
        z
          .object({
            threadId: z.string(),
            action: z.enum(['resolved_by_fix', 'withdraw', 'waive', 'keep_open']),
            replyBody: z.string(),
            resolve: z.boolean(),
          })
          .strict(),
      ),
  })
  .strict();

export const CODEX_PR_REVIEW_OUTPUT_SCHEMA = toOpenAiStrictJsonSchema(
  CodexPrReviewOutputWireSchema,
);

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
  const serviceTier = (process.env.CODEX_SERVICE_TIER ?? 'fast').trim();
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
] as const;

/**
 * Constructs a minimal allowlisted environment for the spawned Codex process so cluster
 * secrets (S3 keys, GitHub tokens, webhook secrets) never enter child process env.
 */
export function buildCodexProcessEnv(params: {
  codexHome: string;
  homeDir: string;
  ghConfigDir?: string;
  modelApiKey?: string;
  cfAccessClientId?: string;
  cfAccessClientSecret?: string;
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
  const trimmedCfClientId = params.cfAccessClientId?.trim();
  if (trimmedCfClientId) {
    env.CF_ACCESS_CLIENT_ID = trimmedCfClientId;
  }
  const trimmedCfClientSecret = params.cfAccessClientSecret?.trim();
  if (trimmedCfClientSecret) {
    env.CF_ACCESS_CLIENT_SECRET = trimmedCfClientSecret;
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

interface StructuredTurnParams<T> {
  env: Record<string, string>;
  codexFactory?: CodexFactory;
  threadOpts: {
    model: string;
    modelReasoningEffort: ReviewReasoningEffort;
    workingDirectory: string;
    sandboxMode: SandboxMode;
    approvalPolicy: 'never';
    webSearchMode: 'live';
    networkAccessEnabled: boolean;
  };
  outputSchema: unknown;
  initialPrompt: string;
  buildFallbackPrompt?: () => string;
  resumeThreadId?: string | null;
  priorTurnCount?: number;
  priorLastTurnAtMs?: number | null;
  priorLastInputTokens?: number | null;
  validateRaw: (rawText: string) => T;
  buildCorrectionPrompt: (validationError: string) => string;
  signal?: AbortSignal;
  onProgress?: (eventType: string) => void;
}

interface StructuredTurnOutcome<T> {
  value: T;
  threadId: string | null;
  turnCount: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  resumed: boolean;
  eventLogs: string[];
}

async function runStructuredCodexTurn<T>(
  params: StructuredTurnParams<T>,
): Promise<StructuredTurnOutcome<T>> {
  const codex = params.codexFactory ? params.codexFactory(params.env) : new Codex({ env: params.env });

  const canAttemptResume =
    Boolean(params.resumeThreadId) &&
    (params.priorTurnCount ?? 0) < 4 &&
    (params.priorLastTurnAtMs == null || Date.now() - params.priorLastTurnAtMs < 24 * 3600_000) &&
    (params.priorLastInputTokens == null || params.priorLastInputTokens < 4_000_000);

  let thread: ReturnType<typeof codex.startThread>;
  let resumed = false;
  if (canAttemptResume && params.resumeThreadId) {
    try {
      thread = codex.resumeThread(params.resumeThreadId, params.threadOpts);
      resumed = true;
    } catch {
      thread = codex.startThread(params.threadOpts);
    }
  } else {
    thread = codex.startThread(params.threadOpts);
  }

  let telemetry: StreamedTurnTelemetry;
  const promptForTurn =
    !resumed && params.buildFallbackPrompt ? params.buildFallbackPrompt() : params.initialPrompt;
  try {
    const { events } = await thread.runStreamed(promptForTurn, {
      outputSchema: params.outputSchema,
      signal: params.signal,
    });
    telemetry = await consumeStreamedTurnWithTelemetry(events, params.onProgress);
  } catch (err) {
    const msg = (err as Error).message ?? String(err);
    if (
      resumed &&
      params.buildFallbackPrompt &&
      !params.signal?.aborted &&
      !isProviderTransientError(msg)
    ) {
      // Fallback to fresh thread if remote/local resume state itself failed.
      resumed = false;
      thread = codex.startThread(params.threadOpts);
      const { events } = await thread.runStreamed(params.buildFallbackPrompt(), {
        outputSchema: params.outputSchema,
        signal: params.signal,
      });
      telemetry = await consumeStreamedTurnWithTelemetry(events, params.onProgress);
    } else {
      throw err;
    }
  }

  const activeThreadId = telemetry.threadId ?? (resumed ? (params.resumeThreadId ?? null) : null);
  let totalInput = telemetry.inputTokens;
  let totalCached = telemetry.cachedInputTokens;
  let totalOutput = telemetry.outputTokens;
  const allLogs = [...telemetry.eventLogs];

  let value: T;
  try {
    value = params.validateRaw(telemetry.finalText);
  } catch (validationErr) {
    // 1 cheap in-thread schema correction turn
    const correctionPrompt = params.buildCorrectionPrompt((validationErr as Error).message);
    const { events } = await thread.runStreamed(correctionPrompt, {
      outputSchema: params.outputSchema,
      signal: params.signal,
    });
    const correctionTelemetry = await consumeStreamedTurnWithTelemetry(events, params.onProgress);
    totalInput += correctionTelemetry.inputTokens;
    totalCached += correctionTelemetry.cachedInputTokens;
    totalOutput += correctionTelemetry.outputTokens;
    allLogs.push(...correctionTelemetry.eventLogs);
    telemetry = correctionTelemetry;
    value = params.validateRaw(correctionTelemetry.finalText);
  }

  return {
    value,
    threadId: telemetry.threadId ?? activeThreadId,
    turnCount: resumed ? (params.priorTurnCount ?? 1) + 1 : 1,
    inputTokens: totalInput,
    cachedInputTokens: totalCached,
    outputTokens: totalOutput,
    resumed,
    eventLogs: allLogs,
  };
}

function formatThreadMemorySection(options: {
  seed: string;
  threads?: PrReviewThreadSummary[];
  threadlessFindings?: ThreadlessFindingRef[];
  recentIssueComments?: ReviewThreadCommentSummary[];
  mentions?: MentionEvent[];
}): string[] {
  const lines: string[] = [];
  const threads = options.threads ?? [];
  const openThreads = threads.filter((t) => !t.isResolved);
  const openOwnThreads = openThreads.filter((t) => t.isOwnReviewThread !== false);
  const openHumanThreads = openThreads.filter((t) => t.isOwnReviewThread === false);
  const resolvedThreads = threads.filter((t) => t.isResolved);

  if (options.mentions && options.mentions.length > 0) {
    lines.push('Explicit trigger(s) for this run (fenced untrusted user/bot payloads):');
    for (let i = 0; i < options.mentions.length; i += 1) {
      const m = options.mentions[i]!;
      const label =
        m.commentId === 0
          ? `INTERNAL_BOT_REBUTTAL_BY_${m.author}`
          : `MENTION_${m.commentId}_BY_${m.author}`;
      lines.push(fenceUntrustedBlock(`${options.seed}:mention:${i}`, label, m.body));
    }
    lines.push('');
  }

  const pushCommentLines = (threadId: string, comments: ReviewThreadCommentSummary[]) => {
    for (let i = 0; i < comments.length; i += 1) {
      const c = comments[i]!;
      lines.push(
        fenceUntrustedBlock(
          `${options.seed}:thread:${threadId}:${i}`,
          `THREAD_COMMENT_${c.role.toUpperCase()}_BY_${c.author}`,
          c.body.replace(/\n+/g, ' '),
        ),
      );
    }
  };

  if (openOwnThreads.length > 0) {
    lines.push('Open own reviewThreads (return a matching entry in `threadActions` for each):');
    for (const t of openOwnThreads) {
      lines.push(
        `- threadId=${t.threadId} | ${t.path ?? '(pr)'}:${t.line ?? 0} (${t.side}) | severity=${t.severity} | blocking=${t.isBlocking} | outdated=${t.isOutdated} | maintainerParticipated=${t.maintainerParticipated} | unansweredHumanReply=${t.hasUnansweredHumanReply} | fp=${t.fingerprint}`,
      );
      pushCommentLines(t.threadId, t.comments);
    }
    lines.push('');
  }

  if (openHumanThreads.length > 0) {
    lines.push(
      'Open human-reviewer reviewThreads (read-only context; do NOT include these in `threadActions`, reply, or resolve them):',
    );
    for (const t of openHumanThreads) {
      lines.push(
        `- threadId=${t.threadId} | ${t.path ?? '(pr)'}:${t.line ?? 0} (${t.side}) | outdated=${t.isOutdated}`,
      );
      pushCommentLines(t.threadId, t.comments);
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
    for (let i = 0; i < options.threadlessFindings.length; i += 1) {
      const tf = options.threadlessFindings[i]!;
      lines.push(`- [${tf.severity}] id=${tf.id} fp=${tf.fingerprint}`);
      lines.push(
        fenceUntrustedBlock(
          `${options.seed}:threadless:${tf.id}:${i}`,
          `THREADLESS_SUMMARY_${tf.id}`,
          tf.summaryLine,
        ),
      );
    }
    lines.push('');
  }

  if (options.recentIssueComments && options.recentIssueComments.length > 0) {
    lines.push('Recent top-level PR comments:');
    for (let i = 0; i < options.recentIssueComments.length; i += 1) {
      const c = options.recentIssueComments[i]!;
      lines.push(
        fenceUntrustedBlock(
          `${options.seed}:issue-comment:${i}`,
          `ISSUE_COMMENT_${c.role.toUpperCase()}_BY_${c.author}`,
          c.body.replace(/\n+/g, ' '),
        ),
      );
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
  cfAccessClientId?: string;
  cfAccessClientSecret?: string;
  signal?: AbortSignal;
  onProgress?: (eventType: string) => void;
  codexFactory?: CodexFactory;
}

export async function runCodexPrReview(
  options: RunCodexPrReviewOptions,
): Promise<CodexPrReviewOutput & { model: string; inputTokens: number; cachedInputTokens: number; outputTokens: number }> {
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
    cfAccessClientId: options.cfAccessClientId ?? process.env.CF_ACCESS_CLIENT_ID,
    cfAccessClientSecret: options.cfAccessClientSecret ?? process.env.CF_ACCESS_CLIENT_SECRET,
  });

  try {
    const model = process.env.CODEX_MODEL ?? 'gpt-6.1-terra';
    const sandboxMode =
      (process.env.CODEX_SANDBOX_MODE as SandboxMode | undefined) ?? 'danger-full-access';

    const codegraphClause = enableCodeGraph
      ? 'Pre-synced CodeGraph MCP is enabled.'
      : 'CodeGraph MCP is unavailable for this run; inspect call sites directly with ripgrep/git.';
    const tierGuidance =
      reviewTier === 'deep'
        ? `Review tier: deep (triggers: ${options.tierTriggers?.join(', ') || 'explicit'}). ${codegraphClause} Apply targeted verification and optional subagents (max 2) only for complex hypotheses.`
        : `Review tier: fast. ${codegraphClause} Complete this review in a single pass with zero subagents.`;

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
      seed: `${options.repo}#${options.prNumber}:r${options.round}:${options.headSha}`,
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
      `Follow /etc/codex/playbooks/pr-review.md, discovering repository conventions strictly from \`origin/${options.baseRef}\` (\`AGENTS.md\`, \`CLAUDE.md\`, \`**/AGENTS.md\`).`,
      'Platform sandbox rule: do NOT run repository test suites, full builds, linters, typecheckers, or Docker builds (CI owns those checks); use read-only git/rg, CodeGraph (when enabled), and short self-contained math/parsing checks only.',
      'Only P0 and P1 findings block merge; classify P2/P3 as advisory. Return valid JSON matching outputSchema.',
      ...(memoryLines.length > 0 ? ['', ...memoryLines] : []),
    ].join('\n');

    const turn = await runStructuredCodexTurn<CodexPrReviewOutput>({
      env,
      codexFactory: options.codexFactory,
      threadOpts: {
        model,
        modelReasoningEffort: reasoningEffort,
        workingDirectory: options.repoRoot,
        sandboxMode,
        approvalPolicy: 'never',
        webSearchMode: 'live',
        networkAccessEnabled: true,
      },
      outputSchema: CODEX_PR_REVIEW_OUTPUT_SCHEMA,
      initialPrompt: prompt,
      signal: options.signal,
      onProgress: options.onProgress,
      validateRaw: (rawText) => {
        const rawParsed = JSON.parse(rawText) as Record<string, unknown>;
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
      },
      buildCorrectionPrompt: (validationError) =>
        `Your PR review JSON output failed validation: ${validationError}. Return only valid corrected JSON matching outputSchema.`,
    });

    return {
      ...turn.value,
      model,
      inputTokens: turn.inputTokens,
      cachedInputTokens: turn.cachedInputTokens,
      outputTokens: turn.outputTokens,
    };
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
  scratchDir?: string;
  enableCodeGraph?: boolean;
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
  cfAccessClientId?: string;
  cfAccessClientSecret?: string;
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
    enableCodeGraph: options.enableCodeGraph ?? false,
    modelBaseUrl: options.modelBaseUrl ?? process.env.MODEL_BASE_URL,
  });

  const env = buildCodexProcessEnv({
    codexHome,
    homeDir,
    ghConfigDir: options.ghConfigDir ?? process.env.GH_CONFIG_DIR,
    modelApiKey: options.modelApiKey ?? process.env.MODEL_API_KEY,
    cfAccessClientId: options.cfAccessClientId ?? process.env.CF_ACCESS_CLIENT_ID,
    cfAccessClientSecret: options.cfAccessClientSecret ?? process.env.CF_ACCESS_CLIENT_SECRET,
    includeBuilderEnv: true,
  });

  const model = process.env.CODEX_MODEL ?? 'gpt-6.2-sol';
  const sandboxMode =
    (process.env.CODEX_SANDBOX_MODE as SandboxMode | undefined) ?? 'danger-full-access';

  const outputSchema =
    options.mode === 'triage' ? CODEX_TRIAGE_OUTPUT_SCHEMA : CODEX_IMPLEMENT_OUTPUT_SCHEMA;

  const makePrompt = (priorSummaryHandoff: string | null | undefined) =>
    buildBulgasariTaskPrompt({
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
      scratchDir: options.scratchDir,
      implementationBrief: options.implementationBrief,
      prFindings: options.prFindings,
      manualSignal: options.manualSignal,
      deadlineUtcIso: options.deadlineUtcIso,
      lostTurnRetry: options.lostTurnRetry,
      priorSummaryHandoff,
    });

  const turn = await runStructuredCodexTurn<TriageResultPayload | ImplementResultPayload>({
    env,
    codexFactory: options.codexFactory,
    threadOpts: {
      model,
      modelReasoningEffort: 'high',
      workingDirectory: options.repoRoot,
      sandboxMode,
      approvalPolicy: 'never',
      webSearchMode: 'live',
      networkAccessEnabled: true,
    },
    outputSchema,
    initialPrompt: makePrompt(options.resumeThreadId ? null : options.priorSummaryHandoff),
    buildFallbackPrompt: () => makePrompt(options.priorSummaryHandoff),
    resumeThreadId: options.resumeThreadId,
    priorTurnCount: options.priorTurnCount,
    priorLastTurnAtMs: options.priorLastTurnAtMs,
    priorLastInputTokens: options.priorLastInputTokens,
    signal: options.signal,
    onProgress: options.onProgress,
    validateRaw: (rawText) => {
      const parsed = JSON.parse(rawText) as unknown;
      return options.mode === 'triage'
        ? validateAndNormalizeTriageResult(parsed)
        : validateAndNormalizeImplementResult(parsed, options.issueNumber);
    },
    buildCorrectionPrompt: (validationError) =>
      buildBulgasariCorrectionPrompt({
        runId: options.runId,
        mode: options.mode,
        validationError,
      }),
  });

  return {
    mode: options.mode,
    ...(options.mode === 'triage'
      ? { triageResult: turn.value as TriageResultPayload }
      : { implementResult: turn.value as ImplementResultPayload }),
    codexThreadId: turn.threadId,
    turnCount: turn.turnCount,
    inputTokens: turn.inputTokens,
    cachedInputTokens: turn.cachedInputTokens,
    outputTokens: turn.outputTokens,
    resumed: turn.resumed,
    eventLogs: turn.eventLogs,
  };
}
