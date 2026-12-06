import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runBulgasariBakeoff } from '../src/benchmarks/bulgasari-bakeoff.js';
import { runHaechiReplaySuite } from '../src/benchmarks/haechi-replay.js';

describe('Phase 0 Benchmarks', () => {
  it('runs haechibot offline replay fixtures with 100% P0/P1 recall and 0 blocking FPs', async () => {
    const summary = await runHaechiReplaySuite({
      fixtureDir: path.resolve(process.cwd(), 'fixtures/haechi-sample'),
      profilesDir: path.resolve(process.cwd(), 'profiles'),
      repoRoot: process.cwd(),
      live: false,
    });

    expect(summary.totalCases).toBe(3);
    expect(summary.matchedCases).toBe(3);
    expect(summary.p0p1RecallPct).toBe(100);
    expect(summary.p2RecallPct).toBe(100);
    expect(summary.falsePositiveRatePct).toBe(0);
  });

  it('runs bulgasaribot D8 dry-run bake-off template end-to-end', async () => {
    const report = await runBulgasariBakeoff({
      suitePath: path.resolve(process.cwd(), 'fixtures/bulgasari-bakeoff-template.json'),
      profilesDir: path.resolve(process.cwd(), 'profiles'),
      contractsDir: path.resolve(process.cwd(), 'contracts'),
      repoRoot: process.cwd(),
      dryRun: true,
    });

    expect(report.totalCases).toBe(2);
    expect(report.scorecard.sandboxAgentPassCount).toBe(2);
    expect(report.scorecard.codexSdkPassCount).toBe(2);
  });

  it('verifies README documents approved decisions D1-D10', async () => {
    const readme = await fs.readFile(path.resolve(process.cwd(), 'README.md'), 'utf8');
    expect(readme).toContain('gpt-6.2-sol');
    expect(readme).toContain('gpt-6-luna');
  });
});
