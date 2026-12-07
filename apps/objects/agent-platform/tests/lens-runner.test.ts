import { MaxTurnsExceededError, type Runner } from '@openai/agents';
import { describe, expect, it } from 'vitest';
import type { RepoProfile } from '../src/config/profiles.js';
import type { ContextPack } from '../src/context-pack/builder.js';
import {
  DEFAULT_CHALLENGER_MAX_TURNS,
  DEFAULT_LENS_MAX_TURNS,
  resolveChallengerMaxTurns,
  runReviewLens,
} from '../src/harness/lens-runner.js';

const testProfile: RepoProfile = {
  repo: 'isac322/cc-lb',
  projectOwner: 'isac322',
  defaultBranch: 'main',
  language: 'rust',
  visualPaths: [],
  testCommands: ['cargo test'],
  lintCommands: [],
  highRiskDependencies: ['sqlx'],
  reviewInvariants: ['Do not hold mutex guards across await points.'],
  hindsightBank: 'repo--isac322--cc-lb',
};

const testPack: ContextPack = {
  repo: 'isac322/cc-lb',
  prNumber: 1458,
  baseSha: 'base123',
  headSha: 'head456',
  changedFiles: [],
  changedSymbols: ['route_request'],
  callerTable: [],
  excerpts: [],
  visualChanged: false,
  totalBytes: 128,
  sha256: 'abc',
  spilloverRequired: false,
};

const testToolsContext = {
  repoRoot: process.cwd(),
  hindsightBank: 'repo--isac322--cc-lb',
  botTag: 'bot:haechi',
};

describe('lens-runner turn budgets and MaxTurnsExceededError recovery', () => {
  it('exposes raised default turn budgets', () => {
    expect(DEFAULT_LENS_MAX_TURNS).toBe(24);
    expect(DEFAULT_CHALLENGER_MAX_TURNS).toBe(12);
    expect(resolveChallengerMaxTurns()).toBe(12);
  });

  it('gracefully finalizes with zero tools when MaxTurnsExceededError is thrown', async () => {
    const calls: Array<{ agentToolsCount: number; maxTurns?: number; input: string }> = [];

    const mockRunner = {
      async run(
        agent: { tools?: unknown[] },
        input: string,
        opts?: { maxTurns?: number },
      ) {
        calls.push({
          agentToolsCount: agent.tools?.length ?? 0,
          maxTurns: opts?.maxTurns,
          input,
        });

        if (calls.length === 1) {
          throw new MaxTurnsExceededError('Max turns (24) exceeded', {
            history: [
              { role: 'assistant', content: 'Checked src/lib.rs line 42' },
            ],
          } as never);
        }

        return {
          finalOutput: {
            lens: 'correctness',
            summary: 'Finalized after turn budget exhaustion.',
            findings: [
              {
                id: 'f1',
                severity: 'P2',
                lens: 'correctness',
                path: 'src/lib.rs',
                line: 42,
                title: 'Missing overflow check',
                evidence: 'Unchecked multiplication on line 42.',
                suggestion: 'Use checked_mul.',
                touchedInCurrentRound: true,
              },
            ],
          },
        };
      },
    } as unknown as Runner;

    const output = await runReviewLens({
      lens: 'correctness',
      scope: 'core_review',
      coreContract: 'Verify correctness.',
      profile: testProfile,
      contextPack: testPack,
      toolsContext: testToolsContext,
      round: 1,
      runner: mockRunner,
    });

    expect(calls).toHaveLength(2);
    expect(calls[0]?.agentToolsCount).toBeGreaterThan(0);
    expect(calls[0]?.maxTurns).toBe(24);
    expect(calls[1]?.agentToolsCount).toBe(0);
    expect(calls[1]?.maxTurns).toBe(2);
    expect(calls[1]?.input).toContain('Checked src/lib.rs line 42');
    expect(output.findings).toHaveLength(1);
    expect(output.findings[0]?.path).toBe('src/lib.rs');
  });

  it('propagates error immediately without finalization when AbortSignal is aborted', async () => {
    const controller = new AbortController();
    let callCount = 0;

    const mockRunner = {
      async run() {
        callCount += 1;
        controller.abort();
        throw new MaxTurnsExceededError('Aborted during run');
      },
    } as unknown as Runner;

    await expect(
      runReviewLens({
        lens: 'security',
        scope: 'core_review',
        coreContract: 'Verify security.',
        profile: testProfile,
        contextPack: testPack,
        toolsContext: testToolsContext,
        round: 1,
        signal: controller.signal,
        runner: mockRunner,
      }),
    ).rejects.toThrow(MaxTurnsExceededError);

    expect(callCount).toBe(1);
  });
});
