import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Context } from '@temporalio/activity';
import { Worker } from '@temporalio/worker';
import type { HaechiActivities } from '../activities/index.js';
import { loadRepoProfile } from '../config/profiles.js';
import {
  evaluateReviewVerdict,
  isCleanMergeOrRebaseCarryover,
} from '../context-pack/r2-policy.js';
import { classifyPrReviewTier } from '../context-pack/review-tier.js';
import { runCodexPrReview } from '../harness/codex-runner.js';
import {
  acquirePrWorktreeSlot,
  ensureRepoMirrorAndInspect,
  fetchPullRequestReviewContext,
  getPullRequestMetadata,
  readTokenFromFile,
} from './github.js';
import { connectTemporalNativeWithRetry } from './temporal-client.js';
import { discardInterruptedPacks } from './review-cache.js';

export function createSandboxHaechiActivities(options: {
  profilesDir: string;
  workspaceBaseDir: string;
  githubTokenFile?: string;
}): Pick<HaechiActivities, 'preflightPrActivity' | 'runCodexReviewActivity'> {
  return {
    async preflightPrActivity(input) {
      const ctx = Context.current();
      ctx.heartbeat({ stage: 'preflight', repo: input.repo, prNumber: input.prNumber });
      const hbTimer = setInterval(() => {
        if (!ctx.cancellationSignal.aborted) {
          ctx.heartbeat({ stage: 'preflight', repo: input.repo, prNumber: input.prNumber });
        }
      }, 25_000);
      try {
        const profile = await loadRepoProfile(input.repo, options.profilesDir);
        const token = await readTokenFromFile(options.githubTokenFile);
        const snapshot = await getPullRequestMetadata(input.repo, input.prNumber, token);

        if (snapshot.state !== 'open') {
          return {
            shouldReview: false,
            skipReason: 'closed',
            projectOwner: profile.projectOwner,
            baseRef: snapshot.baseRef,
            baseSha: snapshot.baseSha,
            headSha: snapshot.headSha,
            currentPatchIds: [],
          };
        }
        if (snapshot.draft) {
          return {
            shouldReview: false,
            skipReason: 'draft',
            projectOwner: profile.projectOwner,
            baseRef: snapshot.baseRef,
            baseSha: snapshot.baseSha,
            headSha: snapshot.headSha,
            currentPatchIds: [],
          };
        }

        const [inspected, reviewCtx] = await Promise.all([
          ensureRepoMirrorAndInspect({
            repo: input.repo,
            prNumber: input.prNumber,
            baseSha: snapshot.baseSha,
            headSha: snapshot.headSha,
            baseRef: snapshot.baseRef,
            lastReviewedSha: input.lastReviewedSha,
            token,
            workspaceBaseDir: options.workspaceBaseDir,
            signal: ctx.cancellationSignal,
          }),
          fetchPullRequestReviewContext({
            repo: input.repo,
            prNumber: input.prNumber,
            projectOwner: profile.projectOwner,
            lastReviewedAt: input.lastReviewedAt,
            token,
          }),
        ]);
        const currentPatchIds = inspected.patchIds;

        const isExplicitMention = (input.mentions?.length ?? 0) > 0;
        const prevPatchIds = input.previousPatchIds ?? [];
        if (
          !isExplicitMention &&
          inspected.patchIdsComplete &&
          reviewCtx.openBlockingThreads.length === 0 &&
          reviewCtx.unansweredHumanComments === 0 &&
          isCleanMergeOrRebaseCarryover(prevPatchIds, currentPatchIds)
        ) {
          return {
            shouldReview: false,
            skipReason: 'clean_carryover',
            projectOwner: profile.projectOwner,
            baseRef: snapshot.baseRef,
            baseSha: snapshot.baseSha,
            headSha: snapshot.headSha,
            currentPatchIds,
          };
        }

        const useIncrementalTier =
          Boolean(input.lastReviewedSha) &&
          input.lastReviewedSha !== snapshot.headSha &&
          inspected.incrementalScope.available;

        const tierDecision = classifyPrReviewTier(
          useIncrementalTier
            ? {
                changedFiles: inspected.incrementalChangedFiles,
                additions: inspected.incrementalAdditions,
                deletions: inspected.incrementalDeletions,
                diffText: inspected.incrementalDiffText,
              }
            : {
                changedFiles: inspected.changedFiles,
                additions: inspected.additions,
                deletions: inspected.deletions,
                diffText: inspected.diffText,
              },
        );

        return {
          shouldReview: true,
          projectOwner: profile.projectOwner,
          baseRef: snapshot.baseRef,
          baseSha: snapshot.baseSha,
          headSha: snapshot.headSha,
          currentPatchIds,
          reviewTier: tierDecision.tier,
          reasoningEffort: tierDecision.reasoningEffort,
          enableCodeGraph: tierDecision.enableCodeGraph,
          tierTriggers: tierDecision.triggers,
          threads: reviewCtx.threads,
          openBlockingThreads: reviewCtx.openBlockingThreads,
          waivedFingerprints: reviewCtx.waivedFingerprints,
          threadlessFindings: reviewCtx.threadlessFindings,
          recentIssueComments: reviewCtx.recentIssueComments,
          incrementalScope: inspected.incrementalScope,
        };
      } finally {
        clearInterval(hbTimer);
      }
    },

    async runCodexReviewActivity(input) {
      const ctx = Context.current();
      ctx.heartbeat({ stage: 'initializing', repo: input.repo, prNumber: input.prNumber });

      let slot: Awaited<ReturnType<typeof acquirePrWorktreeSlot>> | undefined;
      const hbTimer = setInterval(() => {
        if (!ctx.cancellationSignal.aborted) {
          ctx.heartbeat({ stage: slot ? 'codex-running' : 'initializing', repo: input.repo, prNumber: input.prNumber });
        }
      }, 25_000);

      try {
        const profile = await loadRepoProfile(input.repo, options.profilesDir);
        const token = await readTokenFromFile(options.githubTokenFile);
        const reviewTier = input.reviewTier ?? 'fast';
        const reasoningEffort = input.reasoningEffort ?? (reviewTier === 'deep' ? 'high' : 'medium');
        const wantsCodeGraph = input.enableCodeGraph ?? reviewTier === 'deep';

        slot = await acquirePrWorktreeSlot({
          repo: input.repo,
          headSha: input.headSha,
          prNumber: input.prNumber,
          baseRef: input.baseRef,
          baseSha: input.baseSha,
          token,
          workspaceBaseDir: options.workspaceBaseDir,
          enableCodeGraph: wantsCodeGraph,
          signal: ctx.cancellationSignal,
        });
        const enableCodeGraph = wantsCodeGraph && slot.codegraphSynced;

        const ghConfigDir =
          process.env.GH_CONFIG_DIR ??
          (options.githubTokenFile ? path.dirname(options.githubTokenFile) : undefined);

        const codexOutput = await runCodexPrReview({
          repo: input.repo,
          prNumber: input.prNumber,
          baseRef: input.baseRef,
          baseSha: input.baseSha,
          headSha: input.headSha,
          round: input.round,
          profile,
          repoRoot: slot.repoRoot,
          reviewTier,
          reasoningEffort,
          enableCodeGraph,
          tierTriggers: input.tierTriggers,
          lastReviewedSha: input.lastReviewedSha,
          mentions: input.mentions,
          threads: input.threads,
          threadlessFindings: input.threadlessFindings,
          recentIssueComments: input.recentIssueComments,
          incrementalScope: input.incrementalScope,
          codexBaseDir: path.join(options.workspaceBaseDir, 'codex-homes'),
          homeDir: process.env.HOME ?? path.join(options.workspaceBaseDir, 'home'),
          ghConfigDir,
          signal: ctx.cancellationSignal,
          onProgress: (eventType) => {
            if (!ctx.cancellationSignal.aborted) {
              ctx.heartbeat({ stage: 'codex', eventType, prNumber: input.prNumber });
            }
          },
        });

        const priorThreadlessBlockingFingerprints = (input.threadlessFindings ?? [])
          .filter((f) => f.blocking && (f.severity === 'P0' || f.severity === 'P1'))
          .map((f) => f.fingerprint);
        const ownOpenThreadIds = (input.threads ?? [])
          .filter((t) => !t.isResolved && t.isOwnReviewThread !== false)
          .map((t) => t.threadId);

        const verdict = evaluateReviewVerdict({
          round: input.round,
          projectOwner: input.projectOwner,
          findings: codexOutput.findings,
          threadActions: codexOutput.threadActions,
          openBlockingThreads: input.openBlockingThreads,
          ownOpenThreadIds,
          priorThreadlessBlockingFingerprints,
          waivedFingerprints: input.waivedFingerprints,
          incrementalScope: input.incrementalScope,
          ownerNotified: input.ownerNotified,
        });

        ctx.heartbeat({
          stage: 'completed',
          findings: codexOutput.findings.length,
          event: verdict.event,
        });

        return {
          verdict,
          summary: codexOutput.summary,
          reviewBody: codexOutput.reviewBody,
          modelSummary: `codex (${codexOutput.model} ${reviewTier}/${reasoningEffort}${enableCodeGraph ? ' +codegraph' : ''})`,
        };
      } finally {
        clearInterval(hbTimer);
        if (slot) {
          await slot.release();
        }
      }
    },
  };
}

export async function startHaechiWorkerFromEnv(): Promise<void> {
  if (!process.env.MODEL_BASE_URL?.trim()) {
    throw new Error('MODEL_BASE_URL is required for haechi-worker');
  }
  if (!process.env.MODEL_API_KEY?.trim()) {
    throw new Error('MODEL_API_KEY is required for haechi-worker');
  }

  const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const profilesDir = process.env.PROFILES_DIR ?? path.join(pkgRoot, 'profiles');
  const temporalAddress = process.env.TEMPORAL_ADDRESS ?? 'temporal.agent-control.svc:7233';
  const namespace = process.env.TEMPORAL_NAMESPACE ?? 'default';
  const taskQueue = process.env.SANDBOX_TASK_QUEUE ?? 'haechi-sandbox';
  const workspaceBaseDir = process.env.AGENT_WORKSPACE_DIR ?? '/workspace';
  const healthPort = Number.parseInt(process.env.HEALTH_PORT ?? '8083', 10);

  await discardInterruptedPacks();
  const connection = await connectTemporalNativeWithRetry({
    address: temporalAddress,
    role: 'haechi-worker',
  });
  const activities = createSandboxHaechiActivities({
    profilesDir,
    workspaceBaseDir,
    githubTokenFile: process.env.GITHUB_TOKEN_FILE,
  });

  const worker = await Worker.create({
    connection,
    namespace,
    taskQueue,
    activities,
    maxConcurrentActivityTaskExecutions: Number.parseInt(
      process.env.MAX_CONCURRENT_ACTIVITIES ?? '2',
      10,
    ),
  });

  const healthServer = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', role: 'haechi-worker', taskQueue, engine: 'codex-sdk' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => healthServer.listen(healthPort, '0.0.0.0', resolve));

  console.log(
    `[haechi-worker] polling activity-only queue="${taskQueue}" via ${temporalAddress} (engine=codex-sdk)`,
  );
  await worker.run();
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  startHaechiWorkerFromEnv().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
