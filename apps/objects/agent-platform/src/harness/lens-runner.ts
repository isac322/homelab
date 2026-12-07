import { Agent, MaxTurnsExceededError, Runner } from '@openai/agents';
import { z } from 'zod';
import { type ModelScope } from '../config/models.js';
import type { RepoProfile } from '../config/profiles.js';
import type { ContextPack } from '../context-pack/builder.js';
import { type ReviewFinding, ReviewFindingSchema } from '../context-pack/r2-policy.js';
import { buildModelSettingsForScope, createModelProxyProvider } from './model-provider.js';
import { createRepoTools, type RepoToolsContext } from './tools.js';

export const ReviewLensIdSchema = z.enum([
  'correctness',
  'concurrency',
  'security',
  'math',
  'docs_convention',
  'test_audit',
  'challenger',
]);

export type ReviewLensId = z.infer<typeof ReviewLensIdSchema>;

export const LensOutputSchema = z.object({
  lens: ReviewLensIdSchema,
  summary: z.string().min(1),
  findings: z.array(ReviewFindingSchema),
});

export type LensOutput = z.infer<typeof LensOutputSchema>;

export interface RunLensOptions {
  lens: ReviewLensId;
  scope: ModelScope;
  coreContract: string;
  profile: RepoProfile;
  contextPack: ContextPack;
  toolsContext: RepoToolsContext;
  round: number;
  maxTurns?: number;
  signal?: AbortSignal;
  runner?: Runner;
}

const LENS_FOCUS: Record<ReviewLensId, string> = {
  correctness: 'Verify control flow, edge cases, types, error propagation, state transitions, and API contracts.',
  concurrency: 'Check lock scope across await, cancellation safety, race conditions, and cleanup on abort.',
  security: 'Inspect auth checks, path traversal, shell/command injection, secrets handling, and sandbox guards.',
  math: 'Audit numeric precision, rounding, units, quota accounting, and integer overflow/underflow.',
  docs_convention: 'Inspect docs parity and naming/style clarity (report P3-only unless docs mislead on safety).',
  test_audit: 'Verify regression tests cover changed behavior and do not mock out the assertion being tested.',
  challenger: 'Attempt to falsify candidate findings against actual code; remove duplicates and unverified claims.',
};

export const DEFAULT_LENS_MAX_TURNS = 24;
export const DEFAULT_CHALLENGER_MAX_TURNS = 12;

export function resolveMaxTurnsFromEnv(envVar: string, fallback: number): number {
  const raw = process.env[envVar];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function resolveChallengerMaxTurns(): number {
  return resolveMaxTurnsFromEnv('CHALLENGER_MAX_TURNS', DEFAULT_CHALLENGER_MAX_TURNS);
}

function isMaxTurnsError(err: unknown): err is MaxTurnsExceededError {
  return (
    err instanceof MaxTurnsExceededError ||
    (typeof err === 'object' &&
      err !== null &&
      (err as { name?: string }).name === 'MaxTurnsExceededError')
  );
}

function serializeCollectedHistory(history: unknown, maxChars = 24_000): string {
  if (!Array.isArray(history) || history.length === 0) {
    return '[]';
  }
  const seen = new WeakSet<object>();
  let json = '';
  try {
    json = JSON.stringify(history, (_key, value: unknown) => {
      if (typeof value === 'object' && value !== null) {
        if (seen.has(value)) return '[Circular]';
        seen.add(value);
      }
      return value;
    });
  } catch {
    const parts: string[] = [];
    for (const item of history) {
      try {
        parts.push(JSON.stringify(item));
      } catch {
        parts.push(String(item));
      }
    }
    json = `[${parts.join(',')}]`;
  }
  if (json.length <= maxChars) return json;
  return `${json.slice(0, maxChars)}...(truncated ${json.length - maxChars} chars)`;
}

/**
 * Executes a single bounded review lens inside an OpenAI Agents SDK `Agent` with dynamic repo tools
 * and AbortSignal cancellation support.
 */
export async function runReviewLens(options: RunLensOptions): Promise<LensOutput> {
  const { model, modelSettings } = buildModelSettingsForScope(options.scope);
  const tools = createRepoTools(options.toolsContext);
  const effectiveMaxTurns =
    options.maxTurns ?? resolveMaxTurnsFromEnv('REVIEW_LENS_MAX_TURNS', DEFAULT_LENS_MAX_TURNS);

  const baseInstructions = [
    options.coreContract,
    '',
    `## Assigned Lens: ${options.lens}`,
    LENS_FOCUS[options.lens],
    '',
    `## Repository Invariants (${options.profile.repo})`,
    ...options.profile.reviewInvariants.map((inv) => `- ${inv}`),
    '',
    `Turn budget: you have at most ${effectiveMaxTurns} turns including tool calls; finish gathering evidence early enough to emit your final structured JSON.`,
  ];

  const agent = new Agent({
    name: `haechibot-${options.lens}`,
    model,
    modelSettings,
    instructions: baseInstructions.join('\n'),
    tools,
    outputType: LensOutputSchema,
  });

  const runner =
    options.runner ??
    new Runner({
      modelProvider: createModelProxyProvider(),
    });

  const promptPayload = {
    round: options.round,
    repo: options.profile.repo,
    prNumber: options.contextPack.prNumber,
    baseSha: options.contextPack.baseSha,
    headSha: options.contextPack.headSha,
    changedFiles: options.contextPack.changedFiles,
    changedSymbols: options.contextPack.changedSymbols,
    callerTable: options.contextPack.callerTable,
    excerpts: options.contextPack.excerpts,
    visualChanged: options.contextPack.visualChanged,
  };
  const prompt = JSON.stringify(promptPayload);

  try {
    const result = await runner.run(agent, prompt, {
      maxTurns: effectiveMaxTurns,
      signal: options.signal,
    });
    return LensOutputSchema.parse(result.finalOutput);
  } catch (err) {
    if (options.signal?.aborted || !isMaxTurnsError(err)) {
      throw err;
    }

    const collectedNotes = serializeCollectedHistory(
      (err as { state?: { history?: unknown } }).state?.history,
    );
    const finalizerAgent = new Agent({
      name: `haechibot-${options.lens}-finalizer`,
      model,
      modelSettings,
      instructions: [
        ...baseInstructions,
        '',
        'Your tool exploration budget was exhausted. Do not attempt to call tools. Immediately synthesize ONLY the verified findings supported by the collected evidence below into the required JSON schema.',
      ].join('\n'),
      tools: [],
      outputType: LensOutputSchema,
    });
    const finalizePrompt = JSON.stringify({
      ...promptPayload,
      collectedEvidence: collectedNotes,
    });
    const finalResult = await runner.run(finalizerAgent, finalizePrompt, {
      maxTurns: 2,
      signal: options.signal,
    });
    return LensOutputSchema.parse(finalResult.finalOutput);
  }
}

export function deduplicateFindings(outputs: LensOutput[]): ReviewFinding[] {
  const seen = new Set<string>();
  const merged: ReviewFinding[] = [];

  for (const output of outputs) {
    for (const finding of output.findings) {
      const key = `${finding.path}:${finding.line}:${finding.title.toLowerCase().trim()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(finding);
    }
  }

  return merged;
}
