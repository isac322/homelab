import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { NativeConnection, Worker } from '@temporalio/worker';
import { createDefaultHaechiActivities, type BulgasariActivities, type HaechiActivities } from '../activities/index.js';
import { resolveModelPolicy } from '../config/models.js';
import { loadRepoProfile } from '../config/profiles.js';
import { listLegacyHaechiReviews, readTokenFromFile } from './github.js';
import { createS3JsonStore, loadS3ConfigFromEnv, type JsonObjectStore } from './s3.js';

export interface ShadowReport {
  id: string;
  recordedAt: string;
  repo: string;
  prNumber: number;
  headSha: string;
  round: number;
  shadowMode: boolean;
  verdictEvent: string;
  escalateToOwner: boolean;
  escalationMention?: string;
  modelSummary: string;
  summary: string;
  blockingCount: number;
  nonBlockingCount: number;
  blockingFindings: Array<{
    severity: string;
    lens: string;
    path: string;
    line: number;
    title: string;
    evidence: string;
    suggestion: string;
  }>;
  nonBlockingFindings: Array<{
    severity: string;
    lens: string;
    path: string;
    line: number;
    displayTitle: string;
    evidence: string;
  }>;
  legacyHaechiReviews: Array<{
    id: number;
    userLogin: string;
    state: string;
    submittedAt: string;
    commitId: string;
    bodyPreview: string;
  }>;
}

async function ensureTemporalNamespace(
  connection: NativeConnection,
  namespace: string,
): Promise<void> {
  try {
    await connection.workflowService.registerNamespace({
      namespace,
      description: 'homelab agent-platform workflow namespace',
      // protobufjs accepts numeric seconds at runtime even though d.ts widens to Long.
      workflowExecutionRetentionPeriod: { seconds: (14 * 24 * 3600) as unknown as never },
    });
    console.log(`[control-worker] registered Temporal namespace "${namespace}"`);
  } catch (err) {
    const msg = (err as Error).message ?? '';
    if (msg.includes('AlreadyExists') || msg.includes('already exists')) {
      return;
    }
    console.warn(`[control-worker] registerNamespace("${namespace}") warning: ${msg}`);
  }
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
        `[control-worker] waiting for Temporal at ${address} (attempt ${attempt}): ${(err as Error).message}`,
      );
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

export function createControlActivities(options: {
  profilesDir: string;
  contractsDir: string;
  store: JsonObjectStore | null;
  shadowMode: boolean;
  hindsightBrokerUrl: string;
  hindsightBrokerToken: string;
  githubTokenFile?: string;
}): Pick<HaechiActivities, 'publishReviewActivity' | 'retainHindsightActivity'> &
  Pick<BulgasariActivities, 'publishPullRequestActivity' | 'notifyOwnerActivity'> {
  const baseHaechi = createDefaultHaechiActivities({
    profilesDir: options.profilesDir,
    contractsDir: options.contractsDir,
  });

  return {
    async publishReviewActivity(input) {
      const effectiveShadow = input.shadowMode ?? options.shadowMode;
      if (!effectiveShadow) {
        // Hard safety fence in Phase 1 Shadow rollout: never allow non-shadow GitHub writes unless explicitly enabled later.
        throw new Error('Non-shadow GitHub publishing is disabled until Shadow cutover gate (D7) passes.');
      }

      let legacyReviews: ShadowReport['legacyHaechiReviews'] = [];
      try {
        const token = await readTokenFromFile(options.githubTokenFile);
        legacyReviews = await listLegacyHaechiReviews(input.repo, input.prNumber, token);
      } catch (err) {
        console.warn(`[control-worker] read-only legacy review lookup skipped: ${(err as Error).message}`);
      }

      const report: ShadowReport = {
        id: input.idempotencyKey,
        recordedAt: new Date().toISOString(),
        repo: input.repo,
        prNumber: input.prNumber,
        headSha: input.headSha,
        round: input.round,
        shadowMode: true,
        verdictEvent: input.verdict.event,
        escalateToOwner: input.verdict.escalateToOwner,
        escalationMention: input.verdict.escalationMention,
        modelSummary: input.modelSummary ?? 'gpt-6.2-sol',
        summary: input.summary,
        blockingCount: input.verdict.blockingFindings.length,
        nonBlockingCount: input.verdict.nonBlockingFindings.length,
        blockingFindings: input.verdict.blockingFindings.map((f) => ({
          severity: f.finding.severity,
          lens: f.finding.lens,
          path: f.finding.path,
          line: f.finding.line,
          title: f.displayTitle,
          evidence: f.finding.evidence,
          suggestion: f.finding.suggestion,
        })),
        nonBlockingFindings: input.verdict.nonBlockingFindings.map((f) => ({
          severity: f.finding.severity,
          lens: f.finding.lens,
          path: f.finding.path,
          line: f.finding.line,
          displayTitle: f.displayTitle,
          evidence: f.finding.evidence,
        })),
        legacyHaechiReviews: legacyReviews,
      };

      let shadowReportUri = `memory://${input.repo}/pr-${input.prNumber}/${input.headSha}-r${input.round}.json`;
      if (options.store) {
        const key = `shadow-reports/${input.repo}/pr-${input.prNumber}/${input.headSha.slice(0, 12)}-r${input.round}.json`;
        shadowReportUri = await options.store.putJson(key, report);
      }

      console.log(
        `[control-worker] shadow report recorded: ${shadowReportUri} verdict=${report.verdictEvent} blocking=${report.blockingCount} nonBlocking=${report.nonBlockingCount}`,
      );

      return {
        reviewId: `shadow-${input.idempotencyKey}`,
        status: `shadow-recorded:${report.verdictEvent}`,
        shadowReportUri,
      };
    },

    async retainHindsightActivity(input) {
      const policy = resolveModelPolicy('post_retain');
      if (options.shadowMode || !options.hindsightBrokerToken) {
        return baseHaechi.retainHindsightActivity(input);
      }
      const profile = await loadRepoProfile(input.repo, options.profilesDir);
      const res = await fetch(`${options.hindsightBrokerUrl.replace(/\/+$/, '')}/retain`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${options.hindsightBrokerToken}`,
        },
        body: JSON.stringify({
          bank: profile.hindsightBank,
          summary: input.summary,
          tags: [input.botTag, 'bot:shared'],
        }),
      });
      return { retained: res.ok, model: policy.model };
    },

    async publishPullRequestActivity(input) {
      if (options.store) {
        await options.store.putJson(
          `shadow-issues/${input.repo}/issue-${input.issueNumber}/pr-draft.json`,
          input,
        );
      }
      return {
        prNumber: input.existingPrNumber ?? input.issueNumber,
        url: `https://github.com/${input.repo}/issues/${input.issueNumber}`,
      };
    },

    async notifyOwnerActivity(input) {
      if (options.store) {
        await options.store.putJson(
          `shadow-notifications/${input.repo}/issue-${input.issueNumber}-${Date.now()}.json`,
          input,
        );
      }
    },
  };
}

export async function startControlWorkerFromEnv(): Promise<void> {
  const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const profilesDir = process.env.PROFILES_DIR ?? path.join(pkgRoot, 'profiles');
  const contractsDir = process.env.CONTRACTS_DIR ?? path.join(pkgRoot, 'contracts');
  const temporalAddress = process.env.TEMPORAL_ADDRESS ?? 'temporal.agent-control.svc:7233';
  const namespace = process.env.TEMPORAL_NAMESPACE ?? 'default';
  const taskQueue = process.env.CONTROL_TASK_QUEUE ?? 'agent-control';
  const shadowMode = (process.env.SHADOW_MODE ?? 'true').toLowerCase() !== 'false';
  const healthPort = Number.parseInt(process.env.HEALTH_PORT ?? '8084', 10);

  let store: JsonObjectStore | null = null;
  try {
    store = createS3JsonStore(await loadS3ConfigFromEnv());
  } catch (err) {
    console.warn(`[control-worker] S3 store disabled: ${(err as Error).message}`);
  }

  let brokerToken = process.env.HINDSIGHT_BROKER_AUTH_TOKEN ?? '';
  if (!brokerToken && process.env.HINDSIGHT_BROKER_AUTH_FILE) {
    brokerToken = await fs.readFile(process.env.HINDSIGHT_BROKER_AUTH_FILE, 'utf8').then((s) => s.trim()).catch(() => '');
  }

  const connection = await connectWithRetry(temporalAddress);
  await ensureTemporalNamespace(connection, namespace);

  const prebuiltBundlePath = path.join(pkgRoot, 'dist', 'workflow-bundle.js');
  let workerWorkflowOption:
    | { workflowBundle: { codePath: string } }
    | { workflowsPath: string };
  try {
    await fs.access(prebuiltBundlePath);
    workerWorkflowOption = { workflowBundle: { codePath: prebuiltBundlePath } };
  } catch {
    workerWorkflowOption = {
      workflowsPath: path.join(pkgRoot, 'src', 'workflows', 'index.ts'),
    };
  }

  const activities = createControlActivities({
    profilesDir,
    contractsDir,
    store,
    shadowMode,
    hindsightBrokerUrl:
      process.env.HINDSIGHT_BROKER_URL ?? 'http://hindsight-broker.agent-control.svc:8081',
    hindsightBrokerToken: brokerToken,
    githubTokenFile: process.env.GITHUB_TOKEN_FILE,
  });

  const worker = await Worker.create({
    connection,
    namespace,
    taskQueue,
    ...workerWorkflowOption,
    activities,
  });

  const healthServer = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', role: 'control-worker', taskQueue, shadowMode }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => healthServer.listen(healthPort, '0.0.0.0', resolve));

  console.log(
    `[control-worker] polling queue="${taskQueue}" ns="${namespace}" at ${temporalAddress} (shadowMode=${shadowMode})`,
  );
  await worker.run();
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  startControlWorkerFromEnv().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
