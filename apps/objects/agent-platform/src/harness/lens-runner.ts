import { Agent, Runner } from '@openai/agents';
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

/**
 * Executes a single bounded review lens inside an OpenAI Agents SDK `Agent` with dynamic repo tools
 * and AbortSignal cancellation support.
 */
export async function runReviewLens(options: RunLensOptions): Promise<LensOutput> {
  const { model, modelSettings } = buildModelSettingsForScope(options.scope);
  const tools = createRepoTools(options.toolsContext);

  const agent = new Agent({
    name: `haechibot-${options.lens}`,
    model,
    modelSettings,
    instructions: [
      options.coreContract,
      '',
      `## Assigned Lens: ${options.lens}`,
      LENS_FOCUS[options.lens],
      '',
      `## Repository Invariants (${options.profile.repo})`,
      ...options.profile.reviewInvariants.map((inv) => `- ${inv}`),
    ].join('\n'),
    tools,
    outputType: LensOutputSchema,
  });

  const runner =
    options.runner ??
    new Runner({
      modelProvider: createModelProxyProvider(),
    });

  const prompt = JSON.stringify({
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
  });

  const result = await runner.run(agent, prompt, {
    maxTurns: options.maxTurns ?? 9,
    signal: options.signal,
  });

  return LensOutputSchema.parse(result.finalOutput);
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
