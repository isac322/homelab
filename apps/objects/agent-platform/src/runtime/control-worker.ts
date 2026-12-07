import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import type { BulgasariControlActivities, HaechiActivities } from '../activities/index.js';
import { MAX_VISUAL_ARTIFACT_BYTES } from '../bulgasari/contracts.js';
import { formatFindingMarker, type EvaluatedReviewVerdict } from '../context-pack/r2-policy.js';
import { mentionSignal } from '../workflows/pr-review.js';
import {
  readTokenFromFile,
  setReviewCommitStatus,
  submitPullRequestReview,
  type PullRequestInlineCommentInput,
} from './github.js';
import {
  type StagedVisualArtifactInput,
  assignAndNotifyPrReady,
  createIdempotentSecurityAdvisory,
  ensureAndApplyLabels,
  getFullPrReconciliationState,
  postCommentReaction,
  postIdempotentIssueComment,
  publishVisualEvidenceBranchAndPatchPr,
  pushBundleAndUpsertPullRequest,
  squashMergePullRequest,
} from './github-bulgasari.js';
import { createS3JsonStore, loadS3ConfigFromEnv, type JsonObjectStore } from './s3.js';

const SAFE_VISUAL_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const LOG_PUT_TTL_SECONDS = 28_800;
const STAGING_ARTIFACT_PUT_TTL_SECONDS = 1_800;

export function assertScopedStagingKey(
  s3Key: string,
  repo: string,
  issueNumber: number,
  requiredSuffix?: string,
): void {
  const expectedPrefix = `staging/${repo}/issue-${issueNumber}/`;
  if (
    !s3Key.startsWith(expectedPrefix) ||
    s3Key.includes('..') ||
    s3Key.includes('\\') ||
    /[\0-\x1f\x7f\s]/.test(s3Key) ||
    (requiredSuffix && !s3Key.endsWith(requiredSuffix))
  ) {
    throw new Error(`Invalid or out-of-scope staging S3 key "${s3Key}" for ${repo}#${issueNumber}`);
  }
}

export function sanitizeVisualArtifactPath(workDir: string, rawId: string): string {
  if (!SAFE_VISUAL_ID_RE.test(rawId) || rawId === '.' || rawId === '..') {
    throw new Error(`Invalid visual artifact id "${rawId}"`);
  }
  const resolvedRoot = path.resolve(workDir);
  const candidate = path.resolve(resolvedRoot, `${crypto.randomUUID()}-${rawId}`);
  if (!candidate.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error(`Resolved visual artifact path escaped workDir for "${rawId}"`);
  }
  return candidate;
}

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
    path: string | null;
    line: number | null;
    title: string;
    evidence: string;
    suggestion: string;
  }>;
  nonBlockingFindings: Array<{
    severity: string;
    lens: string;
    path: string | null;
    line: number | null;
    displayTitle: string;
    evidence: string;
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

async function ensureMaintenanceSchedule(client: Client, taskQueue: string): Promise<void> {
  try {
    const handle = client.schedule.getHandle('bulgasari-maintenance-periodic');
    try {
      await handle.describe();
      return;
    } catch {
      // Create schedule if absent
    }
    await client.schedule.create({
      scheduleId: 'bulgasari-maintenance-periodic',
      spec: {
        intervals: [{ every: '30 minutes' }],
      },
      action: {
        type: 'startWorkflow',
        workflowType: 'bulgasariMaintenanceWorkflow',
        taskQueue,
        args: [],
      },
      policies: {
        overlap: 'SKIP',
      },
    });
    console.log('[control-worker] registered schedule "bulgasari-maintenance-periodic"');
  } catch (err) {
    console.warn(`[control-worker] schedule setup warning: ${(err as Error).message}`);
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

function formatLiveReviewPayload(input: {
  round: number;
  summary: string;
  reviewBody?: string;
  carryover?: boolean;
  modelSummary?: string;
  verdict: EvaluatedReviewVerdict;
}): { body: string; comments: PullRequestInlineCommentInput[] } {
  const parts: string[] = [];
  if (input.verdict.escalateToOwner && input.verdict.escalationMention) {
    parts.push(
      `${input.verdict.escalationMention} — unresolved blocking findings remain after Round ${input.round}.`,
    );
  }
  const narrative = (input.reviewBody?.trim() || input.summary.trim()).trim();
  if (narrative) {
    parts.push(narrative);
  }

  const comments: PullRequestInlineCommentInput[] = [];
  const bodyBlockingLines: string[] = [];

  for (const item of input.verdict.blockingFindings) {
    const marker = formatFindingMarker({
      id: item.finding.id,
      fingerprint: item.fingerprint,
      severity: item.finding.severity,
      blocking: true,
    });
    const textBody = `**[${item.finding.severity}] ${item.displayTitle}**\n\n${item.finding.evidence}\n\n**Suggestion:** ${item.finding.suggestion}\n\n${marker}`;

    if (
      item.finding.path !== null &&
      item.finding.line !== null &&
      item.finding.line > 0 &&
      !item.suppressInlineCreation
    ) {
      comments.push({
        path: item.finding.path,
        line: item.finding.line,
        side: item.finding.side,
        body: textBody,
      });
    } else if (!item.suppressInlineCreation) {
      const loc = item.finding.path ? `${item.finding.path}${item.finding.line ? `:${item.finding.line}` : ''}` : 'PR-level';
      bodyBlockingLines.push(`- **\`${loc}\`** — ${textBody}`);
    }
  }

  if (bodyBlockingLines.length > 0) {
    parts.push(`### Blocking Findings\n\n${bodyBlockingLines.join('\n\n')}`);
  }

  if (input.verdict.nonBlockingFindings.length > 0) {
    const advisoryLines = input.verdict.nonBlockingFindings.map((item) => {
      const marker = formatFindingMarker({
        id: item.finding.id,
        fingerprint: item.fingerprint,
        severity: item.finding.severity,
        blocking: false,
      });
      const loc = item.finding.path ? `${item.finding.path}${item.finding.line ? `:${item.finding.line}` : ''}` : 'PR';
      return `- **[${item.finding.severity} / non-blocking] ${item.displayTitle}** (\`${loc}\`)\n  ${item.finding.evidence}\n  **Suggestion:** ${item.finding.suggestion}\n  ${marker}`;
    });
    parts.push(`### Advisory Notes (Non-blocking)\n\n${advisoryLines.join('\n\n')}`);
  }

  const footer = input.carryover
    ? `_Reviewed by haechibot (clean merge/rebase carryover) · Round ${input.round}_`
    : `_Reviewed by haechibot (${input.modelSummary ?? 'codex'}) · Round ${input.round}_`;
  parts.push(footer);

  return { body: parts.join('\n\n'), comments };
}

export function createControlActivities(options: {
  store: JsonObjectStore | null;
  shadowMode: boolean;
  githubTokenFile?: string;
  bulgasariTokenFile?: string;
  mirrorsRoot?: string;
  temporalClient?: Pick<Client, 'workflow'> | null;
}): Pick<HaechiActivities, 'publishReviewActivity' | 'setReviewStatusActivity'> &
  BulgasariControlActivities {
  const resolveBulgasariToken = () =>
    readTokenFromFile(options.bulgasariTokenFile ?? options.githubTokenFile);
  const mirrorsRoot = options.mirrorsRoot ?? path.join(os.tmpdir(), 'control-mirrors');

  return {
    async setReviewStatusActivity(input) {
      const effectiveShadow = input.shadowMode ?? options.shadowMode;
      if (effectiveShadow) {
        return;
      }
      const token = await readTokenFromFile(options.githubTokenFile);
      await setReviewCommitStatus({
        repo: input.repo,
        sha: input.headSha,
        state: input.state,
        description: input.description,
        targetUrl: input.targetUrl,
        token,
      });
    },

    async publishReviewActivity(input) {
      const effectiveShadow = input.shadowMode ?? options.shadowMode;
      const nowIso = new Date().toISOString();

      if (effectiveShadow) {
        const report: ShadowReport = {
          id: input.idempotencyKey,
          recordedAt: nowIso,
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
          publishedAt: nowIso,
          shadowReportUri,
        };
      }

      const token = await readTokenFromFile(options.githubTokenFile);
      const { body, comments } = formatLiveReviewPayload(input);
      const submitted = await submitPullRequestReview({
        repo: input.repo,
        prNumber: input.prNumber,
        headSha: input.headSha,
        event: input.verdict.event,
        body,
        comments,
        threadActions: input.verdict.threadActions,
        idempotencyKey: input.idempotencyKey,
        token,
      });

      if (!submitted.stale && submitted.status !== 'skipped:closed' && submitted.status !== 'skipped:stale') {
        const statusState = input.verdict.event === 'APPROVE' ? 'success' : 'failure';
        const statusDesc =
          input.verdict.event === 'APPROVE'
            ? 'Approved by haechibot[bot]'
            : input.verdict.event === 'REQUEST_CHANGES'
              ? 'Changes requested'
              : 'Not approved';
        await setReviewCommitStatus({
          repo: input.repo,
          sha: input.headSha,
          state: statusState,
          description: statusDesc,
          targetUrl: submitted.htmlUrl,
          token,
        });
      }

      if (options.store) {
        const auditKey = `published-reviews/${input.repo}/pr-${input.prNumber}/${input.headSha.slice(0, 12)}-r${input.round}.json`;
        await options.store
          .putJson(auditKey, {
            recordedAt: nowIso,
            ...submitted,
            repo: input.repo,
            prNumber: input.prNumber,
            headSha: input.headSha,
            round: input.round,
            modelSummary: input.modelSummary ?? 'codex',
            blockingCount: input.verdict.blockingFindings.length,
            nonBlockingCount: input.verdict.nonBlockingFindings.length,
          })
          .catch((err) => {
            console.warn(`[control-worker] audit upload skipped: ${(err as Error).message}`);
          });
      }

      console.log(
        `[control-worker] live review ${submitted.status} on ${input.repo}#${input.prNumber}@${input.headSha.slice(0, 8)} id=${submitted.reviewId} stale=${submitted.stale}`,
      );

      return {
        reviewId: submitted.reviewId,
        status: submitted.status,
        publishedAt: nowIso,
      };
    },

    // --- Bulgasaribot Control Activities ---

    async postCommentReactionActivity(input) {
      const token = await resolveBulgasariToken();
      await postCommentReaction({
        repo: input.repo,
        targetType: input.targetType,
        commentId: input.commentId,
        content: input.content,
        token,
      });
    },

    async applyIssueLabelsActivity(input) {
      const token = await resolveBulgasariToken();
      return ensureAndApplyLabels({
        repo: input.repo,
        issueNumber: input.issueNumber,
        add: input.add,
        remove: input.remove,
        managed: input.managed,
        token,
      });
    },

    async postIdempotentCommentActivity(input) {
      const token = await resolveBulgasariToken();
      return postIdempotentIssueComment({
        repo: input.repo,
        issueNumber: input.issueNumber,
        markerKey: input.markerKey,
        body: input.body,
        token,
      });
    },

    async createSecurityAdvisoryActivity(input) {
      const token = await resolveBulgasariToken();
      return createIdempotentSecurityAdvisory({
        repo: input.repo,
        issueNumber: input.issueNumber,
        idempotencyKey: input.idempotencyKey,
        advisory: input.advisory,
        token,
      });
    },

    async mintStagingUploadTicketsActivity(input) {
      if (!options.store) {
        throw new Error('S3 store is required on control-worker to mint staging upload tickets');
      }
      const prefix = `staging/${input.repo}/issue-${input.issueNumber}/${input.runId}`;
      const bundleS3Key = `${prefix}/changes.bundle`;
      const logS3Key = `${prefix}/turn.jsonl`;
      const bundleTicket = await options.store.createPresignedPutUrl(
        bundleS3Key,
        'application/octet-stream',
        STAGING_ARTIFACT_PUT_TTL_SECONDS,
      );
      const logTicket = await options.store.createPresignedPutUrl(
        logS3Key,
        'application/x-ndjson',
        LOG_PUT_TTL_SECONDS,
      );
      const visualPutTickets: Array<{ s3Key: string; putUrl: string }> = [];
      for (let i = 0; i < input.maxVisualCount; i += 1) {
        const s3Key = `${prefix}/visual-${i}`;
        const t = await options.store.createPresignedPutUrl(
          s3Key,
          'application/octet-stream',
          STAGING_ARTIFACT_PUT_TTL_SECONDS,
        );
        visualPutTickets.push({ s3Key, putUrl: t.url });
      }
      return {
        bundleS3Key,
        bundlePutUrl: bundleTicket.url,
        logS3Key,
        logPutUrl: logTicket.url,
        visualPutTickets,
      };
    },

    async publishBundleAndPrActivity(input) {
      if (!options.store) {
        throw new Error('S3 store is required on control-worker to unbundle PR changes');
      }
      assertScopedStagingKey(input.bundleS3Key, input.repo, input.issueNumber, '/changes.bundle');
      const token = await resolveBulgasariToken();
      const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bulgasari-bundle-'));
      const bundlePath = path.join(workDir, 'changes.bundle');
      try {
        const dl = await options.store.downloadToFile(
          input.bundleS3Key,
          bundlePath,
          64 * 1024 * 1024,
        );
        if (dl.bytes !== input.bundleBytes || dl.sha256 !== input.bundleSha256) {
          throw new Error(
            `Bundle integrity mismatch for ${input.bundleS3Key}: expected ${input.bundleSha256} (${input.bundleBytes}B), got ${dl.sha256} (${dl.bytes}B)`,
          );
        }
        const result = await pushBundleAndUpsertPullRequest({
          repo: input.repo,
          issueNumber: input.issueNumber,
          branchName: input.branchName,
          defaultBranch: input.defaultBranch,
          baseSha: input.baseSha,
          expectedHeadSha: input.headSha,
          expectedRemoteOldSha: input.remoteHeadSha,
          bundleFilePath: bundlePath,
          title: input.title,
          body: input.body,
          existingPrNumber: input.existingPrNumber,
          mirrorsRoot,
          token,
        });
        await options.store.deleteObject(input.bundleS3Key).catch(() => undefined);
        return result;
      } finally {
        await fs.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
      }
    },

    async publishVisualEvidenceActivity(input) {
      if (!options.store) {
        throw new Error('S3 store is required on control-worker to publish visual evidence');
      }
      const token = await resolveBulgasariToken();
      const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bulgasari-visual-'));
      try {
        const staged: StagedVisualArtifactInput[] = [];
        for (const item of input.artifacts) {
          assertScopedStagingKey(item.s3Key, input.repo, input.issueNumber);
          const localFilePath = sanitizeVisualArtifactPath(workDir, item.id);
          const dl = await options.store.downloadToFile(
            item.s3Key,
            localFilePath,
            MAX_VISUAL_ARTIFACT_BYTES,
          );
          if (dl.bytes !== item.bytes || dl.sha256 !== item.sha256) {
            throw new Error(`Visual artifact S3 digest mismatch for ${item.id}`);
          }
          staged.push({ ...item, localFilePath });
        }
        const result = await publishVisualEvidenceBranchAndPatchPr({
          repo: input.repo,
          prNumber: input.prNumber,
          headSha: input.headSha,
          defaultBranch: input.defaultBranch,
          bodyIntro: input.bodyIntro,
          artifacts: staged,
          reuseExisting: input.reuseExisting,
          mirrorsRoot,
          tempDir: workDir,
          token,
        });
        for (const item of input.artifacts) {
          await options.store.deleteObject(item.s3Key).catch(() => undefined);
        }
        return result;
      } finally {
        await fs.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
      }
    },

    async reconcilePrStateActivity(input) {
      const token = await resolveBulgasariToken();
      return getFullPrReconciliationState({
        repo: input.repo,
        prNumber: input.prNumber,
        token,
      });
    },

    async assignAndNotifyPrReadyActivity(input) {
      const token = await resolveBulgasariToken();
      return assignAndNotifyPrReady({
        repo: input.repo,
        prNumber: input.prNumber,
        projectOwner: input.projectOwner,
        expectedHeadSha: input.expectedHeadSha,
        token,
      });
    },

    async squashMergePrActivity(input) {
      const token = await resolveBulgasariToken();
      return squashMergePullRequest({
        repo: input.repo,
        prNumber: input.prNumber,
        expectedHeadSha: input.expectedHeadSha,
        token,
      });
    },

    async signalHaechiRereviewActivity(input) {
      if (!options.temporalClient) return;
      const wfId = `pr-review:${input.repo}#${input.prNumber}`;
      try {
        const handle = options.temporalClient.workflow.getHandle(wfId);
        await handle.signal(mentionSignal, {
          commentId: 0,
          author: input.repo.split('/', 1)[0] ?? 'owner',
          body: `@haechibot review — ${input.reason}`,
          targetHeadSha: input.headSha,
        });
      } catch (err) {
        console.warn(`[control-worker] signalHaechiRereview(${wfId}) warning: ${(err as Error).message}`);
      }
    },

    async sweepStaleStagingObjectsActivity() {
      if (!options.store) return { deletedCount: 0 };
      const deletedCount = await options.store.sweepPrefixOlderThan('staging/', 24 * 3600_000);
      return { deletedCount };
    },
  };
}

export async function startControlWorkerFromEnv(): Promise<void> {
  const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const temporalAddress = process.env.TEMPORAL_ADDRESS ?? 'temporal.agent-control.svc:7233';
  const namespace = process.env.TEMPORAL_NAMESPACE ?? 'default';
  const taskQueue = process.env.CONTROL_TASK_QUEUE ?? 'agent-control';
  const shadowMode = (process.env.SHADOW_MODE ?? 'false').toLowerCase() === 'true';
  const healthPort = Number.parseInt(process.env.HEALTH_PORT ?? '8084', 10);

  let store: JsonObjectStore | null = null;
  try {
    store = createS3JsonStore(await loadS3ConfigFromEnv());
  } catch (err) {
    console.warn(`[control-worker] S3 store disabled: ${(err as Error).message}`);
  }

  const connection = await connectWithRetry(temporalAddress);
  await ensureTemporalNamespace(connection, namespace);

  const { Connection } = await import('@temporalio/client');
  const temporalConnection = await Connection.connect({ address: temporalAddress });
  const temporalClient = new Client({ connection: temporalConnection, namespace });

  await ensureMaintenanceSchedule(temporalClient, taskQueue);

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
    store,
    shadowMode,
    githubTokenFile: process.env.GITHUB_WRITE_TOKEN_FILE ?? process.env.GITHUB_TOKEN_FILE,
    bulgasariTokenFile: process.env.BULGASARI_GITHUB_WRITE_TOKEN_FILE,
    mirrorsRoot: process.env.CONTROL_MIRRORS_DIR ?? '/tmp/control-mirrors',
    temporalClient,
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
