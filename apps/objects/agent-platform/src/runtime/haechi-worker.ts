import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Context } from '@temporalio/activity';
import { NativeConnection, Worker } from '@temporalio/worker';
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
  getPullRequestMetadata,
  readTokenFromFile,
} from './github.js';

async function connectWithRetry(address: string): Promise<NativeConnection> {
  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      return await NativeConnection.connect({ address });
    } catch (err) {
      if (attempt >= 30) throw err;
      const delayMs = Math.min(5000, attempt * 1000);
      console.warn(
        `[haechi-worker] waiting for Temporal server at ${address} (attempt ${attempt}): ${(err as Error).message}`,
      );
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

export function createSandboxHaechiActivities(options: {
  profilesDir: string;
  workspaceBaseDir: string;
  githubTokenFile?: string;
}): Pick<HaechiActivities, 'preflightPrActivity' | 'runCodexReviewActivity'> {
  return {
    async preflightPrActivity(input) {
      const ctx = Context.current();
      ctx.heartbeat({ stage: 'preflight', repo: input.repo, prNumber: input.prNumber });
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
          changedFiles: [],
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
          changedFiles: [],
          currentPatchIds: [],
        };
      }

      const inspected = await ensureRepoMirrorAndInspect({
        repo: input.repo,
        prNumber: input.prNumber,
        baseSha: snapshot.baseSha,
        headSha: snapshot.headSha,
        baseRef: snapshot.baseRef,
        token,
        workspaceBaseDir: options.workspaceBaseDir,
      });
      const currentPatchIds = inspected.patchIds;

      const prevPatchIds = input.previousPatchIds ?? [];
      if (isCleanMergeOrRebaseCarryover(prevPatchIds, currentPatchIds)) {
        return {
          shouldReview: false,
          skipReason: 'clean_carryover',
          carryoverApproved: true,
          projectOwner: profile.projectOwner,
          baseRef: snapshot.baseRef,
          baseSha: snapshot.baseSha,
          headSha: snapshot.headSha,
          changedFiles: inspected.changedFiles,
          currentPatchIds,
        };
      }

      const tierDecision = classifyPrReviewTier({
        changedFiles: inspected.changedFiles,
        additions: inspected.additions,
        deletions: inspected.deletions,
        diffText: inspected.diffText,
      });

      return {
        shouldReview: true,
        projectOwner: profile.projectOwner,
        baseRef: snapshot.baseRef,
        baseSha: snapshot.baseSha,
        headSha: snapshot.headSha,
        changedFiles: inspected.changedFiles,
        currentPatchIds,
        reviewTier: tierDecision.tier,
        reasoningEffort: tierDecision.reasoningEffort,
        enableCodeGraph: tierDecision.enableCodeGraph,
        tierTriggers: tierDecision.triggers,
      };
    },

    async runCodexReviewActivity(input) {
      const ctx = Context.current();
      ctx.heartbeat({ stage: 'initializing', repo: input.repo, prNumber: input.prNumber });

      const profile = await loadRepoProfile(input.repo, options.profilesDir);
      const reviewTier = input.reviewTier ?? 'fast';
      const reasoningEffort = input.reasoningEffort ?? (reviewTier === 'deep' ? 'high' : 'medium');
      const wantsCodeGraph = input.enableCodeGraph ?? reviewTier === 'deep';

      const slot = await acquirePrWorktreeSlot({
        repo: input.repo,
        headSha: input.headSha,
        workspaceBaseDir: options.workspaceBaseDir,
        enableCodeGraph: wantsCodeGraph,
      });
      const enableCodeGraph = wantsCodeGraph && slot.codegraphSynced;

      const ghConfigDir =
        process.env.GH_CONFIG_DIR ??
        (options.githubTokenFile ? path.dirname(options.githubTokenFile) : undefined);

      const hbTimer = setInterval(() => {
        if (!ctx.cancellationSignal.aborted) {
          ctx.heartbeat({ stage: 'codex-running', repo: input.repo, prNumber: input.prNumber });
        }
      }, 25_000);

      try {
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

        const verdict = evaluateReviewVerdict({
          round: input.round,
          isBotAuthor: input.isBotAuthor,
          projectOwner: input.projectOwner,
          findings: codexOutput.findings,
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
          modelSummary: `codex (gpt-6.2-sol ${reviewTier}/${reasoningEffort}${enableCodeGraph ? ' +codegraph' : ''})`,
        };
      } finally {
        clearInterval(hbTimer);
        await slot.release();
      }
    },
  };
}

export async function startHaechiWorkerFromEnv(): Promise<void> {
  const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const profilesDir = process.env.PROFILES_DIR ?? path.join(pkgRoot, 'profiles');
  const temporalAddress = process.env.TEMPORAL_ADDRESS ?? 'temporal.agent-control.svc:7233';
  const namespace = process.env.TEMPORAL_NAMESPACE ?? 'default';
  const taskQueue = process.env.SANDBOX_TASK_QUEUE ?? 'haechi-sandbox';
  const workspaceBaseDir = process.env.AGENT_WORKSPACE_DIR ?? '/workspace';
  const healthPort = Number.parseInt(process.env.HEALTH_PORT ?? '8083', 10);

  const connection = await connectWithRetry(temporalAddress);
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
