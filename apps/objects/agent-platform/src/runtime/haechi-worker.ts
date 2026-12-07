import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Context } from '@temporalio/activity';
import { NativeConnection, Worker } from '@temporalio/worker';
import type { HaechiActivities } from '../activities/index.js';
import { loadRepoProfile } from '../config/profiles.js';
import { buildContextPack } from '../context-pack/builder.js';
import {
  classifyDependabotPr,
  classifyPrChangeKind,
  isCleanMergeOrRebaseCarryover,
  isDependencyFile,
} from '../context-pack/classifier.js';
import { evaluateReviewVerdict } from '../context-pack/r2-policy.js';
import {
  deduplicateFindings,
  resolveChallengerMaxTurns,
  runReviewLens,
  type LensOutput,
  type ReviewLensId,
} from '../harness/lens-runner.js';
import type { HindsightClient } from '../harness/tools.js';
import { checkoutPrWorktree, getPullRequestSnapshot, readTokenFromFile } from './github.js';
import { createS3JsonStore, loadS3ConfigFromEnv, parseS3Uri, type JsonObjectStore } from './s3.js';

function createBrokerHindsightClient(brokerUrl: string): HindsightClient {
  return {
    async recall(params) {
      const res = await fetch(`${brokerUrl.replace(/\/+$/, '')}/recall`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${params.capabilityToken}`,
        },
        body: JSON.stringify({
          bank: params.bank,
          query: params.query,
          tags: params.tags,
          limit: params.limit,
        }),
      });
      if (!res.ok) {
        return [];
      }
      const data = (await res.json()) as {
        items?: Array<{ id?: string; content: string; tags?: string[]; referencedPaths?: string[] }>;
      };
      return data.items ?? [];
    },
  };
}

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
        `[haechi-worker] waiting for Temporal proxy at ${address} (attempt ${attempt}): ${(err as Error).message}`,
      );
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

export function createSandboxHaechiActivities(options: {
  profilesDir: string;
  contractsDir: string;
  workspaceBaseDir: string;
  store: JsonObjectStore | null;
  hindsightBrokerUrl: string;
  hindsightBrokerToken: string;
  githubTokenFile?: string;
}): Pick<
  HaechiActivities,
  | 'preflightPrActivity'
  | 'buildContextPackActivity'
  | 'runReviewLensActivity'
  | 'synthesizeAndChallengeActivity'
> {
  const hindsightClient =
    options.hindsightBrokerUrl && options.hindsightBrokerToken
      ? createBrokerHindsightClient(options.hindsightBrokerUrl)
      : undefined;

  return {
    async preflightPrActivity(input) {
      const ctx = Context.current();
      ctx.heartbeat({ stage: 'preflight', repo: input.repo, prNumber: input.prNumber });
      const profile = await loadRepoProfile(input.repo, options.profilesDir);
      const token = await readTokenFromFile(options.githubTokenFile);
      const snapshot = await getPullRequestSnapshot(input.repo, input.prNumber, token);

      if (snapshot.state !== 'open') {
        return {
          shouldReview: false,
          skipReason: 'closed',
          isDependabot: snapshot.isDependabot,
          changeKind: 'code',
          lenses: [],
          modelScope: 'core_review',
          projectOwner: profile.projectOwner,
          changedFiles: snapshot.changedFiles,
          currentPatchIds: [],
        };
      }
      if (snapshot.draft) {
        return {
          shouldReview: false,
          skipReason: 'draft',
          isDependabot: snapshot.isDependabot,
          changeKind: 'code',
          lenses: [],
          modelScope: 'core_review',
          projectOwner: profile.projectOwner,
          changedFiles: snapshot.changedFiles,
          currentPatchIds: [],
        };
      }

      const worktree = await checkoutPrWorktree({
        repo: input.repo,
        baseSha: snapshot.baseSha,
        headSha: snapshot.headSha,
        token,
        workspaceBaseDir: options.workspaceBaseDir,
      });

      let currentPatchIds: string[] = [];
      try {
        currentPatchIds = worktree.patchIds;
      } finally {
        await worktree.cleanup();
      }

      const prevPatchIds = input.previousPatchIds ?? [];
      if (isCleanMergeOrRebaseCarryover(prevPatchIds, currentPatchIds)) {
        return {
          shouldReview: false,
          skipReason: 'clean_carryover',
          carryoverApproved: true,
          isDependabot: snapshot.isDependabot,
          changeKind: classifyPrChangeKind(snapshot.changedFiles),
          lenses: [],
          modelScope: 'docs_convention_p3',
          projectOwner: profile.projectOwner,
          changedFiles: snapshot.changedFiles,
          currentPatchIds,
        };
      }

      if (snapshot.isDependabot) {
        const depClass = classifyDependabotPr(
          {
            isDependabot: true,
            title: snapshot.title,
            changedFiles: snapshot.changedFiles,
            hasCodeChanges: snapshot.changedFiles.some((f) => !isDependencyFile(f)),
            updates: snapshot.dependabotUpdates,
          },
          profile,
        );
        if (depClass.tier === 'D0') {
          return {
            shouldReview: false,
            skipReason: 'dependabot_d0',
            carryoverApproved: true,
            isDependabot: true,
            dependabotTier: 'D0',
            changeKind: 'code',
            lenses: [],
            modelScope: 'dependabot_d1',
            projectOwner: profile.projectOwner,
            changedFiles: snapshot.changedFiles,
            currentPatchIds,
          };
        }
        return {
          shouldReview: true,
          isDependabot: true,
          dependabotTier: depClass.tier,
          changeKind: 'code',
          lenses: depClass.tier === 'D1' ? ['correctness', 'security'] : ['correctness', 'security', 'test_audit'],
          modelScope: depClass.modelScope ?? 'dependabot_d2',
          projectOwner: profile.projectOwner,
          changedFiles: snapshot.changedFiles,
          currentPatchIds,
        };
      }

      const changeKind = classifyPrChangeKind(snapshot.changedFiles);
      const isDocsOnly = changeKind === 'docs_prose';

      return {
        shouldReview: true,
        isDependabot: false,
        changeKind,
        lenses: isDocsOnly
          ? ['docs_convention']
          : ['correctness', 'concurrency', 'security', 'test_audit'],
        modelScope: isDocsOnly ? 'docs_convention_p3' : 'core_review',
        projectOwner: profile.projectOwner,
        changedFiles: snapshot.changedFiles,
        currentPatchIds,
      };
    },

    async buildContextPackActivity(input) {
      const ctx = Context.current();
      ctx.heartbeat({ stage: 'context-pack', repo: input.repo, prNumber: input.prNumber });
      const profile = await loadRepoProfile(input.repo, options.profilesDir);
      const token = await readTokenFromFile(options.githubTokenFile);
      const snapshot = await getPullRequestSnapshot(input.repo, input.prNumber, token);

      const worktree = await checkoutPrWorktree({
        repo: input.repo,
        baseSha: snapshot.baseSha,
        headSha: snapshot.headSha,
        token,
        workspaceBaseDir: options.workspaceBaseDir,
      });

      try {
        const s3Bucket = options.store?.bucket;
        const pack = await buildContextPack({
          repoRoot: worktree.repoRoot,
          profile,
          prNumber: input.prNumber,
          baseSha: snapshot.baseSha,
          headSha: snapshot.headSha,
          unifiedDiff: snapshot.unifiedDiff,
          s3SpilloverBaseUri: s3Bucket ? `s3://${s3Bucket}/context-packs` : undefined,
        });

        if (pack.spilloverRequired && pack.artifactRef && options.store) {
          const { key } = parseS3Uri(pack.artifactRef.uri);
          await options.store.putJson(key, pack);
          return {
            spilloverRef: pack.artifactRef,
            sha256: pack.sha256,
            bytes: pack.totalBytes,
          };
        }

        return {
          inlinePack: pack,
          sha256: pack.sha256,
          bytes: pack.totalBytes,
        };
      } finally {
        await worktree.cleanup();
      }
    },

    async runReviewLensActivity(input) {
      const ctx = Context.current();
      ctx.heartbeat({ lens: input.lens, stage: 'initializing' });
      const profile = await loadRepoProfile(input.repo, options.profilesDir);
      const coreContract = await fs.readFile(
        path.join(options.contractsDir, 'haechibot-core.md'),
        'utf8',
      );

      let contextPack = input.contextPackHandle.inlinePack;
      if (!contextPack && input.contextPackHandle.spilloverRef && options.store) {
        const { key } = parseS3Uri(input.contextPackHandle.spilloverRef.uri);
        contextPack = (await options.store.getJson(key)) ?? undefined;
      }
      if (!contextPack) {
        throw new Error('Missing ContextPack payload and spilloverRef could not be hydrated.');
      }

      const token = await readTokenFromFile(options.githubTokenFile);
      const worktree = await checkoutPrWorktree({
        repo: input.repo,
        baseSha: contextPack.baseSha,
        headSha: contextPack.headSha,
        token,
        workspaceBaseDir: options.workspaceBaseDir,
      });

      const hbTimer = setInterval(() => {
        if (!ctx.cancellationSignal.aborted) {
          ctx.heartbeat({ lens: input.lens, stage: 'running' });
        }
      }, 25_000);

      try {
        const output = await runReviewLens({
          lens: input.lens,
          scope: input.scope,
          coreContract,
          profile,
          contextPack,
          toolsContext: {
            repoRoot: worktree.repoRoot,
            hindsightBank: profile.hindsightBank,
            botTag: 'bot:haechi',
            hindsightClient,
            hindsightCapabilityToken: options.hindsightBrokerToken,
          },
          round: input.round,
          signal: ctx.cancellationSignal,
        });
        ctx.heartbeat({ lens: input.lens, stage: 'completed', findings: output.findings.length });
        return output;
      } finally {
        clearInterval(hbTimer);
        await worktree.cleanup();
      }
    },

    async synthesizeAndChallengeActivity(input) {
      const ctx = Context.current();
      ctx.heartbeat({ stage: 'synthesizing', repo: input.repo, prNumber: input.prNumber });
      const merged = deduplicateFindings(input.lensOutputs);

      // Run a Challenger verification pass when multiple candidate findings exist so unsupported items are pruned.
      let vettedFindings = merged;
      if (merged.length > 0 && (process.env.CHALLENGER_ENABLED ?? 'true').toLowerCase() !== 'false') {
        try {
          const profile = await loadRepoProfile(input.repo, options.profilesDir);
          const coreContract = await fs.readFile(
            path.join(options.contractsDir, 'haechibot-core.md'),
            'utf8',
          );
          const token = await readTokenFromFile(options.githubTokenFile);
          const snapshot = await getPullRequestSnapshot(input.repo, input.prNumber, token);
          const worktree = await checkoutPrWorktree({
            repo: input.repo,
            baseSha: snapshot.baseSha,
            headSha: snapshot.headSha,
            token,
            workspaceBaseDir: options.workspaceBaseDir,
          });
          const hbTimer = setInterval(() => {
            if (!ctx.cancellationSignal.aborted) {
              ctx.heartbeat({ stage: 'challenging', repo: input.repo, prNumber: input.prNumber });
            }
          }, 25_000);
          try {
            const challengePack = await buildContextPack({
              repoRoot: worktree.repoRoot,
              profile,
              prNumber: input.prNumber,
              baseSha: snapshot.baseSha,
              headSha: snapshot.headSha,
              unifiedDiff: snapshot.unifiedDiff,
              maxExcerptLinesPerFile: 60,
            });
            const challengerRes: LensOutput = await runReviewLens({
              lens: 'challenger' as ReviewLensId,
              scope: 'core_review',
              coreContract: `${coreContract}\n\n## Candidate Findings To Verify\n${JSON.stringify(merged)}`,
              profile,
              contextPack: challengePack,
              toolsContext: {
                repoRoot: worktree.repoRoot,
                hindsightBank: profile.hindsightBank,
                botTag: 'bot:haechi',
                hindsightClient,
                hindsightCapabilityToken: options.hindsightBrokerToken,
              },
              round: input.round,
              maxTurns: resolveChallengerMaxTurns(),
              signal: ctx.cancellationSignal,
            });
            vettedFindings = challengerRes.findings;
          } finally {
            clearInterval(hbTimer);
            await worktree.cleanup();
          }
        } catch (err) {
          console.warn(
            `[haechi-worker] challenger pass failed, retaining deduplicated lens findings: ${(err as Error).message}`,
          );
          vettedFindings = merged;
        }
      }

      return evaluateReviewVerdict({
        round: input.round,
        isBotAuthor: input.isBotAuthor,
        projectOwner: input.projectOwner,
        findings: vettedFindings,
      });
    },
  };
}

export async function startHaechiWorkerFromEnv(): Promise<void> {
  const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const profilesDir = process.env.PROFILES_DIR ?? path.join(pkgRoot, 'profiles');
  const contractsDir = process.env.CONTRACTS_DIR ?? path.join(pkgRoot, 'contracts');
  const temporalAddress =
    process.env.TEMPORAL_ADDRESS ?? 'temporal-sandbox-proxy.agent-control.svc:7234';
  const namespace = process.env.TEMPORAL_NAMESPACE ?? 'default';
  const taskQueue = process.env.SANDBOX_TASK_QUEUE ?? 'haechi-sandbox';
  const workspaceBaseDir = process.env.AGENT_WORKSPACE_DIR ?? '/workspace';
  const healthPort = Number.parseInt(process.env.HEALTH_PORT ?? '8083', 10);

  let store: JsonObjectStore | null = null;
  try {
    store = createS3JsonStore(await loadS3ConfigFromEnv());
  } catch (err) {
    console.warn(`[haechi-worker] S3 store disabled: ${(err as Error).message}`);
  }

  let brokerToken = process.env.HINDSIGHT_BROKER_AUTH_TOKEN ?? '';
  if (!brokerToken && process.env.HINDSIGHT_BROKER_AUTH_FILE) {
    brokerToken = await fs
      .readFile(process.env.HINDSIGHT_BROKER_AUTH_FILE, 'utf8')
      .then((s) => s.trim())
      .catch(() => '');
  }

  const connection = await connectWithRetry(temporalAddress);
  const activities = createSandboxHaechiActivities({
    profilesDir,
    contractsDir,
    workspaceBaseDir,
    store,
    hindsightBrokerUrl:
      process.env.HINDSIGHT_BROKER_URL ?? 'http://hindsight-broker.agent-control.svc:8081',
    hindsightBrokerToken: brokerToken,
    githubTokenFile: process.env.GITHUB_TOKEN_FILE,
  });

  const worker = await Worker.create({
    connection,
    namespace,
    taskQueue,
    activities,
    maxConcurrentActivityTaskExecutions: Number.parseInt(
      process.env.MAX_CONCURRENT_ACTIVITIES ?? '4',
      10,
    ),
  });

  const healthServer = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', role: 'haechi-worker', taskQueue }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => healthServer.listen(healthPort, '0.0.0.0', resolve));

  console.log(
    `[haechi-worker] polling activity-only queue="${taskQueue}" via ${temporalAddress}`,
  );
  await worker.run();
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  startHaechiWorkerFromEnv().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
