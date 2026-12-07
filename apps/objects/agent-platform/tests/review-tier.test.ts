import { describe, expect, it } from 'vitest';
import { classifyPrReviewTier } from '../src/context-pack/review-tier.js';

describe('classifyPrReviewTier', () => {
  it('assigns fast/medium without CodeGraph for small dependency updates even with large lockfiles', () => {
    const decision = classifyPrReviewTier({
      changedFiles: ['site/package.json', 'site/pnpm-lock.yaml', 'README.md'],
      additions: 12,
      deletions: 8,
      diffText: '+  "astro": "^7.4.14"\n',
    });

    expect(decision).toEqual({
      tier: 'fast',
      reasoningEffort: 'medium',
      enableCodeGraph: false,
      triggers: [],
    });
  });

  it('short-circuits docs-only PRs to fast/medium even with >10 files, >400 lines, and keyword matches', () => {
    const decision = classifyPrReviewTier({
      changedFiles: Array.from({ length: 15 }, (_, i) => `docs/guide-${i}.md`).concat(['LICENSE']),
      additions: 900,
      deletions: 250,
      diffText: '+tokio::spawn(async { execFile("sh"); });\n',
    });

    expect(decision).toEqual({
      tier: 'fast',
      reasoningEffort: 'medium',
      enableCodeGraph: false,
      triggers: [],
    });
  });

  it('escalates to deep/high with CodeGraph on large code diffs', () => {
    const decision = classifyPrReviewTier({
      changedFiles: ['src/a.ts', 'src/b.ts'],
      additions: 320,
      deletions: 95,
      diffText: '+export const x = 1;\n',
    });

    expect(decision.tier).toBe('deep');
    expect(decision.reasoningEffort).toBe('high');
    expect(decision.enableCodeGraph).toBe(true);
    expect(decision.triggers).toContain('large-diff');
  });

  it('escalates to deep/high with CodeGraph on concurrency, security, math, or high-risk paths', () => {
    const pathDecision = classifyPrReviewTier({
      changedFiles: ['pkg/csi/node_stage.go'],
      additions: 15,
      deletions: 5,
    });
    expect(pathDecision.tier).toBe('deep');
    expect(pathDecision.triggers).toContain('high-risk-path');

    const diffDecision = classifyPrReviewTier({
      changedFiles: ['src/proxy.rs'],
      additions: 8,
      deletions: 2,
      diffText: '+let guard = Mutex::new(state);\n+Command::new("sh");\n',
    });
    expect(diffDecision.tier).toBe('deep');
    expect(diffDecision.triggers).toEqual(expect.arrayContaining(['concurrency', 'security-injection']));
  });
});
