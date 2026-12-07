import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Codex, type SandboxMode, type ThreadEvent } from '@openai/codex-sdk';
import { z } from 'zod';
import type { RepoProfile } from '../config/profiles.js';
import { ReviewFindingSchema } from '../context-pack/r2-policy.js';
import type { ReviewReasoningEffort, ReviewTier } from '../context-pack/review-tier.js';

const execFileAsync = promisify(execFile);

export const CodexPrReviewOutputSchema = z.object({
  summary: z.string().min(1),
  reviewBody: z.string(),
  findings: z.array(ReviewFindingSchema),
});

export type CodexPrReviewOutput = z.infer<typeof CodexPrReviewOutputSchema>;

export const CODEX_PR_REVIEW_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'reviewBody', 'findings'],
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
          'title',
          'evidence',
          'suggestion',
          'touchedInCurrentRound',
        ],
        properties: {
          id: { type: 'string' },
          lens: { type: 'string' },
          severity: { type: 'string', enum: ['P0', 'P1', 'P2', 'P3'] },
          path: { type: 'string' },
          line: { type: 'integer', minimum: 1 },
          title: { type: 'string' },
          evidence: { type: 'string' },
          suggestion: { type: 'string' },
          touchedInCurrentRound: { type: 'boolean' },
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

export type CodexFactory = (env: Record<string, string>) => Pick<Codex, 'startThread'>;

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
 * Prepares an ephemeral per-run CODEX_HOME containing system AGENTS.md and config.toml
 * with the checked-out PR worktree explicitly pinned as `trust_level = "untrusted"`.
 * Injects `[mcp_servers.codegraph]` only when requested (`deep` review tier or issue tasks).
 */
export async function prepareIsolatedCodexHome(params: {
  baseDir: string;
  repoRoot: string;
  etcCodexDir?: string;
  enableCodeGraph?: boolean;
}): Promise<string> {
  const etcDir = params.etcCodexDir ?? process.env.ETC_CODEX_DIR ?? '/etc/codex';
  await fs.mkdir(params.baseDir, { recursive: true });
  const codexHome = await fs.mkdtemp(path.join(params.baseDir, 'codex-home-'));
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

  const codegraphBlock = params.enableCodeGraph ? CODEGRAPH_MCP_CONFIG_BLOCK : '';
  const trustBlock = `\n[projects.${JSON.stringify(params.repoRoot)}]\ntrust_level = "untrusted"\n`;
  await fs.writeFile(
    path.join(codexHome, 'config.toml'),
    `${baseConfig}${codegraphBlock}${trustBlock}`,
    { mode: 0o600 },
  );

  return codexHome;
}

/**
 * Constructs a minimal allowlisted environment for the spawned Codex process so cluster
 * secrets (S3 keys, Hindsight tokens, webhook secrets) never enter child process env.
 */
export function buildCodexProcessEnv(params: {
  codexHome: string;
  homeDir: string;
  ghConfigDir?: string;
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
  return env;
}

async function consumeStreamedTurn(
  events: AsyncGenerator<ThreadEvent>,
  onProgress?: (eventType: string) => void,
): Promise<string> {
  let finalText = '';
  for await (const event of events) {
    onProgress?.(event.type);
    if (event.type === 'item.completed' && event.item.type === 'agent_message') {
      finalText = event.item.text;
    } else if (event.type === 'turn.failed') {
      throw new Error(`Codex turn failed: ${event.error.message}`);
    } else if (event.type === 'error') {
      throw new Error(`Codex stream error: ${event.message}`);
    }
  }
  if (!finalText) {
    throw new Error('Codex turn completed without an agent_message output.');
  }
  return finalText;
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
  codexBaseDir?: string;
  homeDir?: string;
  ghConfigDir?: string;
  etcCodexDir?: string;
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
  });

  const env = buildCodexProcessEnv({
    codexHome,
    homeDir,
    ghConfigDir: options.ghConfigDir ?? process.env.GH_CONFIG_DIR,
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

    const roundGuidance =
      options.round > 1 && options.lastReviewedSha
        ? `Previous reviewed head SHA: ${options.lastReviewedSha}. Inspect \`git diff ${options.lastReviewedSha}..${options.headSha}\` to identify lines newly touched in Round ${options.round} (\`touchedInCurrentRound\`).`
        : `Round 1 initial review: mark findings on lines changed in \`git diff origin/${options.baseRef}...${options.headSha}\` as \`touchedInCurrentRound: true\`.`;

    const prompt = [
      `Review pull request #${options.prNumber} in ${options.repo} (Round ${options.round}).`,
      `Base branch: ${options.baseRef} (${options.baseSha}), PR head SHA: ${options.headSha}.`,
      roundGuidance,
      tierGuidance,
      `Follow /etc/codex/pr-review.md, reading PR metadata via \`gh\` (read-only) and repository conventions strictly from \`origin/${options.baseRef}\`.`,
      'Do NOT run repository test suites, full builds, linters, typecheckers, or Docker builds (CI already runs those); use read-only git/rg, CodeGraph (when enabled), and short self-contained math/parsing checks only.',
      'Return valid JSON matching outputSchema.',
      '',
      `Repository invariants (${options.profile.repo}):`,
      ...options.profile.reviewInvariants.map((inv) => `- ${inv}`),
    ].join('\n');

    const { events } = await thread.runStreamed(prompt, {
      outputSchema: CODEX_PR_REVIEW_OUTPUT_SCHEMA,
      signal: options.signal,
    });

    const finalText = await consumeStreamedTurn(events, options.onProgress);
    const parsed = JSON.parse(finalText) as unknown;
    return CodexPrReviewOutputSchema.parse(parsed);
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
  });

  const env = buildCodexProcessEnv({
    codexHome,
    homeDir,
    ghConfigDir: options.ghConfigDir ?? process.env.GH_CONFIG_DIR,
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
      `Handle GitHub issue #${options.issueNumber} in ${options.profile.repo} (mode: ${options.mode}).`,
      `Title: ${options.title}`,
      '',
      options.body,
      '',
      `Repository invariants (${options.profile.repo}):`,
      ...options.profile.reviewInvariants.map((inv) => `- ${inv}`),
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
