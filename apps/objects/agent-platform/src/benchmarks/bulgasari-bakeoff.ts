import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { loadAllRepoProfiles } from '../config/profiles.js';
import {
  CodexToolAdapter,
  SandboxAgentAdapter,
  type CodingAgentAdapter,
  type IssueTaskMode,
} from '../harness/bulgasari-adapter.js';

export const BakeoffCaseSchema = z.object({
  id: z.string().min(1),
  repo: z.string().min(1),
  issueNumber: z.number().int().positive(),
  mode: z.enum(['triage', 'implement', 'pr_repair']),
  title: z.string().min(1),
  body: z.string().min(1),
  expectedCheckPassed: z.boolean().default(true),
});

export const BakeoffSuiteSchema = z.object({
  suiteName: z.string().min(1),
  cases: z.array(BakeoffCaseSchema).min(1),
});

export type BakeoffSuite = z.infer<typeof BakeoffSuiteSchema>;

export interface EngineBakeoffResult {
  caseId: string;
  engine: 'sandbox-agent' | 'codex-sdk';
  mode: IssueTaskMode;
  passedAllChecks: boolean;
  securityAdvisory: boolean;
  durationMs: number;
  summary: string;
}

export interface BakeoffReport {
  suiteName: string;
  dryRun: boolean;
  totalCases: number;
  results: EngineBakeoffResult[];
  scorecard: {
    sandboxAgentPassCount: number;
    codexSdkPassCount: number;
  };
}

class DryRunMockAdapter implements CodingAgentAdapter {
  readonly engine: 'sandbox-agent' | 'codex-sdk';

  constructor(engine: 'sandbox-agent' | 'codex-sdk') {
    this.engine = engine;
  }

  async runTask(input: Parameters<CodingAgentAdapter['runTask']>[0]) {
    return {
      engine: this.engine,
      mode: input.mode,
      securityAdvisory: false,
      triageOutcome: input.mode === 'triage' ? ('reproduced' as const) : undefined,
      summary: `[dry-run:${this.engine}] verified contract for ${input.profile.repo}#${input.issueNumber}`,
      changedFiles: [],
      checksExecuted: [],
      passedAllChecks: true,
    };
  }
}

/**
 * Runs Decision D8 Phase 0 bake-off comparing `SandboxAgentAdapter` vs `CodexToolAdapter`.
 */
export async function runBulgasariBakeoff(options: {
  suitePath: string;
  profilesDir: string;
  contractsDir: string;
  repoRoot?: string;
  dryRun: boolean;
  engines?: ('sandbox-agent' | 'codex-sdk')[];
}): Promise<BakeoffReport> {
  const suite = BakeoffSuiteSchema.parse(JSON.parse(await fs.readFile(options.suitePath, 'utf8')));
  const profiles = await loadAllRepoProfiles(options.profilesDir);
  const coreContract = await fs.readFile(path.join(options.contractsDir, 'bulgasaribot-core.md'), 'utf8');

  const enginesToRun = options.engines ?? ['sandbox-agent', 'codex-sdk'];
  const adapters: CodingAgentAdapter[] = enginesToRun.map((e) => {
    if (options.dryRun) return new DryRunMockAdapter(e);
    return e === 'sandbox-agent' ? new SandboxAgentAdapter() : new CodexToolAdapter();
  });

  const results: EngineBakeoffResult[] = [];

  for (const item of suite.cases) {
    const profile = profiles.get(item.repo);
    if (!profile) {
      throw new Error(`Missing profile for ${item.repo}`);
    }

    for (const adapter of adapters) {
      const start = Date.now();
      const repoRoot = options.repoRoot ?? process.cwd();
      const runRes = await adapter.runTask({
        issueNumber: item.issueNumber,
        title: item.title,
        body: item.body,
        mode: item.mode,
        profile,
        coreContract,
        repoRoot,
        toolsContext: {
          repoRoot,
          hindsightBank: profile.hindsightBank,
          botTag: 'bot:bulgasari',
        },
      });
      results.push({
        caseId: item.id,
        engine: adapter.engine,
        mode: item.mode,
        passedAllChecks: runRes.passedAllChecks,
        securityAdvisory: runRes.securityAdvisory,
        durationMs: Date.now() - start,
        summary: runRes.summary,
      });
    }
  }

  return {
    suiteName: suite.suiteName,
    dryRun: options.dryRun,
    totalCases: suite.cases.length,
    results,
    scorecard: {
      sandboxAgentPassCount: results.filter((r) => r.engine === 'sandbox-agent' && r.passedAllChecks).length,
      codexSdkPassCount: results.filter((r) => r.engine === 'codex-sdk' && r.passedAllChecks).length,
    },
  };
}

function parseBakeoffArgs(argv: string[]): { suitePath: string; dryRun: boolean; json: boolean } {
  let suitePath = 'fixtures/bulgasari-bakeoff-template.json';
  let dryRun = true;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--suite' && argv[i + 1]) {
      suitePath = argv[i + 1]!;
      i += 1;
    } else if (arg === '--live') {
      dryRun = false;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--json') {
      json = true;
    }
  }
  return { suitePath, dryRun, json };
}

async function main(): Promise<void> {
  const args = parseBakeoffArgs(process.argv.slice(2));
  const pkgRoot = process.cwd();
  const report = await runBulgasariBakeoff({
    suitePath: path.resolve(pkgRoot, args.suitePath),
    profilesDir: path.resolve(pkgRoot, 'profiles'),
    contractsDir: path.resolve(pkgRoot, 'contracts'),
    repoRoot: pkgRoot,
    dryRun: args.dryRun,
  });

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(
    `=== bulgasaribot Bake-off: ${report.suiteName} (${report.totalCases} issues, ${report.dryRun ? 'DRY-RUN' : 'LIVE'}) ===`,
  );
  console.log(
    `Scorecard: SandboxAgent=${report.scorecard.sandboxAgentPassCount}/${report.totalCases} | CodexSDK=${report.scorecard.codexSdkPassCount}/${report.totalCases}`,
  );
  for (const r of report.results) {
    console.log(`- [${r.engine}] ${r.caseId} (${r.mode}): passed=${r.passedAllChecks} - ${r.summary}`);
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
