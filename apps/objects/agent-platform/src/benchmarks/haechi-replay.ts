import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { resolveModelPolicy } from '../config/models.js';
import { loadAllRepoProfiles, type RepoProfile } from '../config/profiles.js';
import { buildContextPack } from '../context-pack/builder.js';
import {
  classifyDependabotPr,
  classifyPrChangeKind,
  isCleanMergeOrRebaseCarryover,
  isDependencyFile,
} from '../context-pack/classifier.js';
import {
  evaluateReviewVerdict,
  type ReviewEventDecision,
  ReviewFindingSchema,
} from '../context-pack/r2-policy.js';
import { runReviewLens, type ReviewLensId } from '../harness/lens-runner.js';

export const HaechiFixtureSchema = z.object({
  id: z.string().min(1),
  repo: z.string().min(1),
  prNumber: z.number().int().positive(),
  round: z.number().int().positive().default(1),
  baseSha: z.string().default('0000000'),
  headSha: z.string().default('1111111'),
  isBotAuthor: z.boolean().default(false),
  isDependabot: z.boolean().default(false),
  previousPatchIds: z.array(z.string()).default([]),
  currentPatchIds: z.array(z.string()).default([]),
  dependabotUpdates: z
    .array(
      z.object({
        name: z.string(),
        fromVersion: z.string().optional(),
        toVersion: z.string().optional(),
        updateType: z.enum(['patch', 'minor', 'major', 'unknown']).optional(),
      }),
    )
    .default([]),
  changedFiles: z.array(z.string()).default([]),
  diffFile: z.string().optional(),
  unifiedDiff: z.string().default(''),
  candidateFindings: z.array(ReviewFindingSchema).default([]),
  expected: z.object({
    dependabotTier: z.enum(['D0', 'D1', 'D2']).optional(),
    modelScope: z.string().optional(),
    event: z.enum(['APPROVE', 'REQUEST_CHANGES', 'COMMENT']),
    escalateToOwner: z.boolean().default(false),
    p0p1Ids: z.array(z.string()).default([]),
    p2Ids: z.array(z.string()).default([]),
    falsePositiveIds: z.array(z.string()).default([]),
  }),
});

export type HaechiFixture = z.infer<typeof HaechiFixtureSchema>;

export interface HaechiCaseReport {
  id: string;
  repo: string;
  prNumber: number;
  dependabotTier?: string;
  model: string;
  reasoningEffort: string;
  carryoverClean: boolean;
  predictedEvent: ReviewEventDecision;
  expectedEvent: ReviewEventDecision;
  escalateToOwner: boolean;
  contextPackBytes: number;
  p0p1Recalled: number;
  p0p1Expected: number;
  p2Recalled: number;
  p2Expected: number;
  falsePositives: number;
  matchedExpectation: boolean;
  durationMs: number;
}

export interface HaechiReplaySummary {
  totalCases: number;
  matchedCases: number;
  p0p1RecallPct: number;
  p2RecallPct: number;
  falsePositiveRatePct: number;
  commentRatePct: number;
  cases: HaechiCaseReport[];
}

export async function runHaechiReplaySuite(options: {
  fixtureDir: string;
  profilesDir: string;
  contractsDir?: string;
  repoRoot?: string;
  live?: boolean;
}): Promise<HaechiReplaySummary> {
  const profiles = await loadAllRepoProfiles(options.profilesDir);
  const entries = (await fs.readdir(options.fixtureDir)).filter((f) => f.endsWith('.json')).sort();
  const cases: HaechiCaseReport[] = [];

  for (const file of entries) {
    const start = Date.now();
    const raw = await fs.readFile(path.join(options.fixtureDir, file), 'utf8');
    const fixture = HaechiFixtureSchema.parse(JSON.parse(raw));
    const profile: RepoProfile | undefined = profiles.get(fixture.repo);
    if (!profile) {
      throw new Error(`Missing profile for fixture repo ${fixture.repo}`);
    }

    let unifiedDiff = fixture.unifiedDiff;
    if (!unifiedDiff && fixture.diffFile) {
      unifiedDiff = await fs.readFile(path.join(options.fixtureDir, fixture.diffFile), 'utf8');
    }

    const carryoverClean = isCleanMergeOrRebaseCarryover(
      fixture.previousPatchIds,
      fixture.currentPatchIds,
    );

    let dependabotTier: string | undefined;
    let modelScope: Parameters<typeof resolveModelPolicy>[0] = 'core_review';
    if (fixture.isDependabot) {
      const depClass = classifyDependabotPr(
        {
          isDependabot: true,
          changedFiles: fixture.changedFiles,
          hasCodeChanges: fixture.changedFiles.some((f) => !isDependencyFile(f)),
          updates: fixture.dependabotUpdates,
        },
        profile,
      );
      dependabotTier = depClass.tier;
      modelScope = depClass.modelScope ?? 'dependabot_d1';
    } else if (classifyPrChangeKind(fixture.changedFiles) === 'docs_prose') {
      modelScope = fixture.round >= 2 ? 'r2_docs_prose' : 'docs_convention_p3';
    }

    const modelPolicy = resolveModelPolicy(modelScope);
    const contextPack = await buildContextPack({
      repoRoot: options.repoRoot ?? process.cwd(),
      profile,
      prNumber: fixture.prNumber,
      baseSha: fixture.baseSha,
      headSha: fixture.headSha,
      unifiedDiff,
    });

    let findings = fixture.candidateFindings;
    if (options.live && !carryoverClean && dependabotTier !== 'D0') {
      const contractPath = path.join(options.contractsDir ?? path.join(options.profilesDir, '..', 'contracts'), 'haechibot-core.md');
      const coreContract = await fs.readFile(contractPath, 'utf8');
      const lenses: ReviewLensId[] =
        modelScope === 'docs_convention_p3' || modelScope === 'r2_docs_prose'
          ? ['docs_convention']
          : ['correctness', 'security'];
      const liveOutputs = await Promise.all(
        lenses.map((lens) =>
          runReviewLens({
            lens,
            scope: modelScope,
            coreContract,
            profile,
            contextPack,
            toolsContext: {
              repoRoot: options.repoRoot ?? process.cwd(),
              hindsightBank: profile.hindsightBank,
              botTag: 'bot:haechi',
            },
            round: fixture.round,
          }),
        ),
      );
      findings = liveOutputs.flatMap((o) => o.findings);
    }

    const verdict = carryoverClean
      ? { event: 'APPROVE' as const, blockingFindings: [], nonBlockingFindings: [], escalateToOwner: false }
      : evaluateReviewVerdict({
          round: fixture.round,
          isBotAuthor: fixture.isBotAuthor,
          projectOwner: profile.projectOwner,
          findings,
        });

    const returnedIds = new Set([
      ...verdict.blockingFindings.map((f) => f.finding.id),
      ...verdict.nonBlockingFindings.map((f) => f.finding.id),
    ]);
    const blockingIds = new Set(verdict.blockingFindings.map((f) => f.finding.id));

    const p0p1Recalled = fixture.expected.p0p1Ids.filter((id) => blockingIds.has(id)).length;
    const p2Recalled = fixture.expected.p2Ids.filter((id) => returnedIds.has(id)).length;
    const falsePositives = fixture.expected.falsePositiveIds.filter((id) => blockingIds.has(id)).length;

    const matchedExpectation =
      verdict.event === fixture.expected.event &&
      verdict.escalateToOwner === fixture.expected.escalateToOwner &&
      (!fixture.expected.dependabotTier || dependabotTier === fixture.expected.dependabotTier);

    cases.push({
      id: fixture.id,
      repo: fixture.repo,
      prNumber: fixture.prNumber,
      dependabotTier,
      model: `${modelPolicy.model} (${modelPolicy.reasoningEffort})`,
      reasoningEffort: modelPolicy.reasoningEffort,
      carryoverClean,
      predictedEvent: verdict.event,
      expectedEvent: fixture.expected.event,
      escalateToOwner: verdict.escalateToOwner,
      contextPackBytes: contextPack.totalBytes,
      p0p1Recalled,
      p0p1Expected: fixture.expected.p0p1Ids.length,
      p2Recalled,
      p2Expected: fixture.expected.p2Ids.length,
      falsePositives,
      matchedExpectation,
      durationMs: Date.now() - start,
    });
  }

  const totalP0P1Expected = cases.reduce((acc, c) => acc + c.p0p1Expected, 0);
  const totalP0P1Recalled = cases.reduce((acc, c) => acc + c.p0p1Recalled, 0);
  const totalP2Expected = cases.reduce((acc, c) => acc + c.p2Expected, 0);
  const totalP2Recalled = cases.reduce((acc, c) => acc + c.p2Recalled, 0);
  const totalFalsePositives = cases.reduce((acc, c) => acc + c.falsePositives, 0);
  const commentCases = cases.filter((c) => c.predictedEvent === 'COMMENT').length;

  return {
    totalCases: cases.length,
    matchedCases: cases.filter((c) => c.matchedExpectation).length,
    p0p1RecallPct: totalP0P1Expected === 0 ? 100 : (totalP0P1Recalled / totalP0P1Expected) * 100,
    p2RecallPct: totalP2Expected === 0 ? 100 : (totalP2Recalled / totalP2Expected) * 100,
    falsePositiveRatePct: cases.length === 0 ? 0 : (totalFalsePositives / cases.length) * 100,
    commentRatePct: cases.length === 0 ? 0 : (commentCases / cases.length) * 100,
    cases,
  };
}

function parseCliArgs(argv: string[]): { fixtureDir: string; live: boolean; json: boolean } {
  let fixtureDir = 'fixtures/haechi-sample';
  let live = false;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--fixture' && argv[i + 1]) {
      fixtureDir = argv[i + 1]!;
      i += 1;
    } else if (arg === '--live') {
      live = true;
    } else if (arg === '--json') {
      json = true;
    }
  }
  return { fixtureDir, live, json };
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  const pkgRoot = process.cwd();
  const summary = await runHaechiReplaySuite({
    fixtureDir: path.resolve(pkgRoot, args.fixtureDir),
    profilesDir: path.resolve(pkgRoot, 'profiles'),
    contractsDir: path.resolve(pkgRoot, 'contracts'),
    repoRoot: pkgRoot,
    live: args.live,
  });

  if (args.json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  console.log(`=== haechibot Phase 0 Replay (${summary.totalCases} cases, ${args.live ? 'LIVE' : 'OFFLINE'}) ===`);
  console.log(
    `Matched: ${summary.matchedCases}/${summary.totalCases} | P0/P1 Recall: ${summary.p0p1RecallPct.toFixed(1)}% | P2 Recall: ${summary.p2RecallPct.toFixed(1)}% | FP Rate: ${summary.falsePositiveRatePct.toFixed(1)}% | COMMENT Rate: ${summary.commentRatePct.toFixed(1)}%`,
  );
  for (const c of summary.cases) {
    console.log(
      `- ${c.id} (${c.repo}#${c.prNumber}): verdict=${c.predictedEvent} expected=${c.expectedEvent} escalate=${c.escalateToOwner} model=${c.model} bytes=${c.contextPackBytes} match=${c.matchedExpectation}`,
    );
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
