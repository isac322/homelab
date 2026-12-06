import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Agent, Runner } from '@openai/agents';
import { Codex } from '@openai/codex-sdk';
import { z } from 'zod';
import { resolveModelPolicy } from '../config/models.js';
import type { RepoProfile } from '../config/profiles.js';
import { buildModelSettingsForScope, createModelProxyProvider } from './model-provider.js';
import { createRepoTools, type RepoToolsContext } from './tools.js';

const execFileAsync = promisify(execFile);

export const IssueTaskModeSchema = z.enum(['triage', 'implement', 'pr_repair']);
export type IssueTaskMode = z.infer<typeof IssueTaskModeSchema>;

export interface IssueTaskInput {
  issueNumber: number;
  title: string;
  body: string;
  mode: IssueTaskMode;
  profile: RepoProfile;
  coreContract: string;
  repoRoot: string;
  toolsContext: RepoToolsContext;
  maxTurns?: number;
  signal?: AbortSignal;
}

export const CodingRunResultSchema = z.object({
  engine: z.enum(['sandbox-agent', 'codex-sdk']),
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

export interface CodingAgentAdapter {
  readonly engine: 'sandbox-agent' | 'codex-sdk';
  runTask(input: IssueTaskInput): Promise<CodingRunResult>;
}

/**
 * Primary Decision D8 adapter: unified `@openai/agents` coding harness using `gpt-6.2-sol` (high)
 * and bounded repo/shell/probe tools.
 */
export class SandboxAgentAdapter implements CodingAgentAdapter {
  readonly engine = 'sandbox-agent' as const;
  private readonly runner?: Runner;

  constructor(runner?: Runner) {
    this.runner = runner;
  }

  async runTask(input: IssueTaskInput): Promise<CodingRunResult> {
    const { model, modelSettings } = buildModelSettingsForScope('bulgasari');
    const tools = createRepoTools(input.toolsContext);

    const agent = new Agent({
      name: `bulgasaribot-${input.mode}`,
      model,
      modelSettings,
      instructions: [
        input.coreContract,
        '',
        `Repository: ${input.profile.repo} (${input.profile.language})`,
        `Test commands: ${input.profile.testCommands.join(' ; ')}`,
        `Lint commands: ${input.profile.lintCommands.join(' ; ')}`,
      ].join('\n'),
      tools,
      outputType: CodingRunResultSchema,
    });

    const runner =
      this.runner ??
      new Runner({
        modelProvider: createModelProxyProvider(),
      });

    const res = await runner.run(
      agent,
      JSON.stringify({
        issueNumber: input.issueNumber,
        mode: input.mode,
        title: input.title,
        body: input.body,
      }),
      {
        maxTurns: input.maxTurns ?? 20,
        signal: input.signal,
      },
    );

    return CodingRunResultSchema.parse(res.finalOutput);
  }
}

/**
 * Fallback/Bake-off Decision D8 adapter backed by `@openai/codex-sdk` for Phase 0 8-10 issue bake-offs.
 */
export class CodexToolAdapter implements CodingAgentAdapter {
  readonly engine = 'codex-sdk' as const;
  private readonly codex: Codex;

  constructor(codex?: Codex) {
    const baseUrl = process.env.MODEL_PROXY_BASE_URL ?? 'http://127.0.0.1:8317/v1';
    const apiKey = process.env.MODEL_PROXY_API_KEY ?? 'proxy-managed';
    this.codex = codex ?? new Codex({ baseUrl, apiKey });
  }

  async runTask(input: IssueTaskInput): Promise<CodingRunResult> {
    const policy = resolveModelPolicy('bulgasari');
    const thread = this.codex.startThread({
      model: policy.model,
      modelReasoningEffort: policy.reasoningEffort,
      workingDirectory: input.repoRoot,
      sandboxMode: input.mode === 'triage' ? 'read-only' : 'workspace-write',
      approvalPolicy: 'never',
      networkAccessEnabled: false,
    });

    const prompt = [
      input.coreContract,
      `Mode: ${input.mode}`,
      `Issue #${input.issueNumber}: ${input.title}`,
      input.body,
    ].join('\n\n');

    const turn = await thread.run(prompt, {
      signal: input.signal,
      outputSchema: {
        type: 'object',
        properties: {
          securityAdvisory: { type: 'boolean' },
          summary: { type: 'string' },
          passedAllChecks: { type: 'boolean' },
        },
        required: ['securityAdvisory', 'summary', 'passedAllChecks'],
      },
    });

    let gitChanged: string[] = [];
    try {
      const { stdout } = await execFileAsync('git', ['diff', '--name-only'], {
        cwd: input.repoRoot,
      });
      gitChanged = stdout
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
    } catch {
      gitChanged = [];
    }

    let parsed: { securityAdvisory?: boolean; summary?: string; passedAllChecks?: boolean } = {};
    try {
      parsed = JSON.parse(turn.finalResponse) as typeof parsed;
    } catch {
      parsed = { summary: turn.finalResponse || 'Codex turn finished', passedAllChecks: false };
    }

    return CodingRunResultSchema.parse({
      engine: 'codex-sdk',
      mode: input.mode,
      securityAdvisory: parsed.securityAdvisory ?? false,
      summary: parsed.summary ?? turn.finalResponse,
      changedFiles: gitChanged,
      checksExecuted: [],
      passedAllChecks: parsed.passedAllChecks ?? false,
    });
  }
}
