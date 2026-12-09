import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Webhooks, createNodeMiddleware } from '@octokit/webhooks';
import { Client, Connection, WorkflowNotFoundError } from '@temporalio/client';
import {
  type ClassifiedBulgasariEvent,
  type TrustedLookupFn,
  TrustUnavailableError,
  classifyBulgasariEvent,
} from '../bulgasari/intake.js';
import { parseIssueNumberFromManagedBranch } from '../bulgasari/workflow-utils.js';
import {
  type RepoProfile,
  loadAllRepoProfiles,
  resolveBulgasariRepoProfile,
} from '../config/profiles.js';
import {
  closedSignal as issueClosedSignal,
  issueCommentSignal,
  issueEditedSignal,
  issueLifecycleWorkflow,
  prSignal,
} from '../workflows/issue-lifecycle.js';
import {
  closedSignal,
  draftSignal,
  mentionSignal,
  prReviewWorkflow,
  synchronizeSignal,
} from '../workflows/pr-review.js';
import {
  getPullRequestMetadata,
  isBotLogin,
  isMaintainerLogin,
  readTokenFromFile,
} from './github.js';

export interface MentionGuardInput {
  repo: string;
  projectOwnerMap: ReadonlyMap<string, string>;
  prAuthor: string;
  commenter: string;
  body: string;
}

export interface MentionGuardResult {
  allowed: boolean;
  reason: string;
  projectOwner?: string;
}

/**
 * Decision D4 Option B guard:
 * Never trust caller-supplied `is_author` booleans on comment payloads.
 * Require a registered repo, an explicit `@haechibot` mention by a non-bot user,
 * and identity matching either `projectOwner` or the canonical PR author.
 */
export function evaluateMentionGuard(input: MentionGuardInput): MentionGuardResult {
  const projectOwner = input.projectOwnerMap.get(input.repo);
  if (!projectOwner) {
    return { allowed: false, reason: `unregistered repository: ${input.repo}` };
  }
  if (!/(?:^|\s)@haechibot\b/i.test(input.body)) {
    return { allowed: false, reason: 'comment does not mention @haechibot' };
  }
  if (isBotLogin(input.commenter)) {
    return { allowed: false, reason: 'ignored bot comment to prevent loop' };
  }
  const isPrAuthor = input.commenter.length > 0 && input.commenter === input.prAuthor;
  const isOwner = input.commenter === projectOwner;
  if (!isOwner && !isPrAuthor) {
    return {
      allowed: false,
      reason: `D4 guard: commenter "${input.commenter}" is neither PR author nor project owner`,
    };
  }
  return { allowed: true, reason: 'verified mention', projectOwner };
}

export interface PullRequestLookupResult {
  number: number;
  headRef: string;
  headSha: string;
  headRepoFullName: string;
  defaultBranch?: string;
}

export interface WebhookServerDeps {
  webhookSecret: string;
  bulgasariWebhookSecret?: string;
  controlTaskQueue: string;
  sandboxTaskQueue: string;
  builderTaskQueue?: string;
  projectOwnerMap: ReadonlyMap<string, string>;
  profiles?: ReadonlyMap<string, RepoProfile>;
  temporalClient: Pick<Client, 'workflow'> | null;
  bulgasariReadTokenFile?: string;
  trustedLookup?: TrustedLookupFn;
  pullRequestLookup?: (repo: string, prNumber: number) => Promise<PullRequestLookupResult | null>;
}

const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;
const BULGASARI_WEBHOOK_PATH = '/webhooks/github/bulgasaribot';

function isWorkflowNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  if (err instanceof WorkflowNotFoundError) return true;
  if ((err as { name?: string }).name === 'WorkflowNotFoundError') return true;
  const msg = ((err as { message?: string }).message ?? '').toLowerCase();
  return msg.includes('workflow not found') || msg.includes('workflow execution not found');
}

function registerWebhookHandlers(webhooks: Webhooks, deps: WebhookServerDeps): void {
  const dispatchMention = async (params: {
    repo: string;
    prNumber: number;
    prAuthor: string;
    commentId: number;
    commenter: string;
    body: string;
    baseSha?: string;
    headSha?: string;
  }): Promise<void> => {
    const check = evaluateMentionGuard({
      repo: params.repo,
      projectOwnerMap: deps.projectOwnerMap,
      prAuthor: params.prAuthor,
      commenter: params.commenter,
      body: params.body,
    });
    if (!check.allowed) {
      console.log(`[agent-webhook] ignored mention on ${params.repo}#${params.prNumber}: ${check.reason}`);
      return;
    }

    if (!deps.temporalClient) return;
    await deps.temporalClient.workflow.signalWithStart(prReviewWorkflow, {
      taskQueue: deps.controlTaskQueue,
      workflowId: `pr-review:${params.repo}#${params.prNumber}`,
      args: [
        {
          repo: params.repo,
          prNumber: params.prNumber,
          baseSha: params.baseSha ?? '',
          headSha: params.headSha ?? '',
          sandboxTaskQueue: deps.sandboxTaskQueue,
        },
      ],
      signal: mentionSignal,
      signalArgs: [
        {
          commentId: params.commentId,
          author: params.commenter,
          body: params.body,
          targetHeadSha: params.headSha || undefined,
        },
      ],
    });
  };

  const dispatchPrSync = async (
    name: string,
    payload: {
      repository: { full_name: string };
      pull_request: {
        number: number;
        draft?: boolean;
        state?: string;
        base?: { sha?: string };
        head?: { sha?: string };
      };
    },
  ): Promise<void> => {
    const repo = payload.repository.full_name;
    if (!deps.projectOwnerMap.has(repo)) {
      console.log(`[agent-webhook] ignored ${name}: unregistered repository ${repo}`);
      return;
    }

    const pr = payload.pull_request;
    if (pr.draft || pr.state !== 'open' || !pr.base?.sha || !pr.head?.sha) {
      return;
    }

    if (!deps.temporalClient) return;
    await deps.temporalClient.workflow.signalWithStart(prReviewWorkflow, {
      taskQueue: deps.controlTaskQueue,
      workflowId: `pr-review:${repo}#${pr.number}`,
      args: [
        {
          repo,
          prNumber: pr.number,
          baseSha: pr.base.sha,
          headSha: pr.head.sha,
          sandboxTaskQueue: deps.sandboxTaskQueue,
        },
      ],
      signal: synchronizeSignal,
      signalArgs: [
        {
          baseSha: pr.base.sha,
          headSha: pr.head.sha,
        },
      ],
    });
  };

  webhooks.on(
    [
      'pull_request.opened',
      'pull_request.reopened',
      'pull_request.ready_for_review',
      'pull_request.synchronize',
    ],
    async ({ name, payload }) => {
      await dispatchPrSync(name, payload);
    },
  );

  webhooks.on('pull_request.edited', async ({ name, payload }) => {
    if (!payload.changes?.base) {
      return;
    }
    await dispatchPrSync(name, payload);
  });

  webhooks.on('pull_request.converted_to_draft', async ({ payload }) => {
    const repo = payload.repository.full_name;
    if (!deps.projectOwnerMap.has(repo) || !deps.temporalClient) {
      return;
    }

    const workflowId = `pr-review:${repo}#${payload.pull_request.number}`;
    try {
      await deps.temporalClient.workflow.getHandle(workflowId).signal(draftSignal);
    } catch (err) {
      if (!isWorkflowNotFoundError(err)) {
        throw err;
      }
      console.warn(
        `[agent-webhook] ignoring draft signal error for ${workflowId}: ${(err as Error).message}`,
      );
    }
  });

  webhooks.on('pull_request.closed', async ({ payload }) => {
    const repo = payload.repository.full_name;
    if (!deps.projectOwnerMap.has(repo) || !deps.temporalClient) {
      return;
    }

    const workflowId = `pr-review:${repo}#${payload.pull_request.number}`;
    try {
      await deps.temporalClient.workflow.getHandle(workflowId).signal(closedSignal);
    } catch (err) {
      if (!isWorkflowNotFoundError(err)) {
        throw err;
      }
      console.warn(
        `[agent-webhook] ignoring closed signal error for ${workflowId}: ${(err as Error).message}`,
      );
    }
  });

  webhooks.on('pull_request_review_comment.created', async ({ payload }) => {
    await dispatchMention({
      repo: payload.repository.full_name,
      prNumber: payload.pull_request.number,
      prAuthor: payload.pull_request.user?.login ?? '',
      commentId: payload.comment.id,
      commenter: payload.comment.user?.login ?? '',
      body: payload.comment.body ?? '',
      baseSha: payload.pull_request.base?.sha ?? '',
      headSha: payload.pull_request.head?.sha ?? '',
    });
  });

  webhooks.on('issue_comment.created', async ({ payload }) => {
    if (!payload.issue.pull_request) {
      return;
    }
    await dispatchMention({
      repo: payload.repository.full_name,
      prNumber: payload.issue.number,
      prAuthor: payload.issue.user?.login ?? '',
      commentId: payload.comment.id,
      commenter: payload.comment.user?.login ?? '',
      body: payload.comment.body ?? '',
    });
  });

  webhooks.onError((event) => {
    console.error('[agent-webhook] webhook processing error:', event.message);
  });
}

async function readRawBody(req: http.IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error('payload_too_large');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function writeJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function handleBulgasariWebhookRequest(params: {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  webhooks: Webhooks;
  deps: WebhookServerDeps;
  recentDeliveries: Set<string>;
}): Promise<void> {
  const { req, res, deps } = params;
  if (req.method !== 'POST') {
    writeJson(res, 405, { error: 'method not allowed' });
    return;
  }

  let rawBody = '';
  try {
    rawBody = await readRawBody(req, MAX_WEBHOOK_BODY_BYTES);
  } catch {
    writeJson(res, 413, { error: 'payload too large' });
    return;
  }

  const sigHeader = req.headers['x-hub-signature-256'];
  const event = req.headers['x-github-event'];
  const delivery = req.headers['x-github-delivery'];
  if (typeof sigHeader !== 'string' || typeof event !== 'string' || typeof delivery !== 'string') {
    writeJson(res, 400, { error: 'missing GitHub webhook headers' });
    return;
  }

  const validSig = await params.webhooks.verify(rawBody, sigHeader).catch(() => false);
  if (!validSig) {
    writeJson(res, 401, { error: 'invalid signature' });
    return;
  }

  if (event === 'ping') {
    writeJson(res, 200, { ok: true, pong: true });
    return;
  }

  if (params.recentDeliveries.has(delivery)) {
    writeJson(res, 200, { ok: true, status: 'duplicate' });
    return;
  }
  params.recentDeliveries.add(delivery);
  if (params.recentDeliveries.size > 5000) {
    const first = params.recentDeliveries.values().next().value;
    if (first) params.recentDeliveries.delete(first);
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    writeJson(res, 400, { error: 'malformed JSON' });
    return;
  }

  const profilesMap =
    deps.profiles ??
    new Map<string, RepoProfile>(
      [...deps.projectOwnerMap.entries()].map(([repo, projectOwner]) => [
        repo,
        { repo, projectOwner, visualPaths: [] },
      ]),
    );

  const trustedLookup: TrustedLookupFn =
    deps.trustedLookup ??
    (async (repo, login) => {
      const profile = resolveBulgasariRepoProfile(repo, profilesMap);
      let token = '';
      try {
        token = await readTokenFromFile(deps.bulgasariReadTokenFile);
      } catch (err) {
        throw new TrustUnavailableError(`bulgasari read token unavailable: ${(err as Error).message}`);
      }
      try {
        return await isMaintainerLogin(repo, login, profile.projectOwner, token, {
          throwOnTransient: true,
        });
      } catch (err) {
        throw new TrustUnavailableError((err as Error).message);
      }
    });

  let classified: ClassifiedBulgasariEvent;
  try {
    classified = await classifyBulgasariEvent({
      event,
      deliveryId: delivery,
      payload,
      trusted: trustedLookup,
      projectOwnerResolver: (repo) => resolveBulgasariRepoProfile(repo, profilesMap).projectOwner,
    });
  } catch (err) {
    if (err instanceof TrustUnavailableError) {
      params.recentDeliveries.delete(delivery);
      writeJson(res, 503, { error: 'permission_unavailable', detail: err.message });
      return;
    }
    params.recentDeliveries.delete(delivery);
    throw err;
  }

  if (classified.kind === 'ignored') {
    writeJson(res, classified.httpStatus, { ok: classified.httpStatus === 202, status: classified.reason });
    return;
  }

  const profile = resolveBulgasariRepoProfile(classified.repo, profilesMap);
  const builderTaskQueue = deps.builderTaskQueue ?? 'bulgasari-builder';
  const tc = deps.temporalClient;

  if (classified.kind === 'issue_opened') {
    if (tc) {
      try {
        await tc.workflow.start(issueLifecycleWorkflow, {
          taskQueue: deps.controlTaskQueue,
          workflowId: `issue-lifecycle:${classified.repo}#${classified.issueNumber}`,
          workflowIdReusePolicy: 'ALLOW_DUPLICATE',
          args: [
            {
              repo: classified.repo,
              issueNumber: classified.issueNumber,
              defaultBranch: classified.defaultBranch,
              title: classified.title,
              body: classified.body,
              actor: classified.actor,
              actorTrusted: classified.trusted,
              projectOwner: profile.projectOwner,
              deliveryId: classified.deliveryId,
              triggerKind: 'issue_opened',
              builderTaskQueue,
              controlTaskQueue: deps.controlTaskQueue,
            },
          ],
        });
      } catch (err) {
        const msg = (err as Error).message ?? '';
        if ((err as Error).name === 'WorkflowExecutionAlreadyStartedError' || msg.includes('already started')) {
          writeJson(res, 200, { ok: true, status: 'already_running', kind: 'issue_opened' });
          return;
        }
        params.recentDeliveries.delete(delivery);
        writeJson(res, 503, { error: 'temporal_unavailable', detail: msg });
        return;
      }
    }
    writeJson(res, 202, { ok: true, status: 'queued', kind: 'issue_opened' });
    return;
  }

  if (classified.kind === 'issue_comment') {
    if (tc) {
      try {
        await tc.workflow.signalWithStart(issueLifecycleWorkflow, {
          taskQueue: deps.controlTaskQueue,
          workflowId: `issue-lifecycle:${classified.repo}#${classified.issueNumber}`,
          workflowIdReusePolicy: 'ALLOW_DUPLICATE',
          args: [
            {
              repo: classified.repo,
              issueNumber: classified.issueNumber,
              defaultBranch: classified.defaultBranch,
              title: classified.title,
              body: classified.issueBody,
              actor: classified.actor,
              actorTrusted: classified.trusted,
              projectOwner: profile.projectOwner,
              deliveryId: classified.deliveryId,
              triggerKind: 'issue_comment',
              builderTaskQueue,
              controlTaskQueue: deps.controlTaskQueue,
            },
          ],
          signal: issueCommentSignal,
          signalArgs: [
            {
              deliveryId: classified.deliveryId,
              commentId: classified.commentId,
              author: classified.actor,
              actorTrusted: classified.trusted,
              title: classified.title,
              body: classified.body,
            },
          ],
        });
      } catch (err) {
        params.recentDeliveries.delete(delivery);
        writeJson(res, 503, { error: 'temporal_unavailable', detail: (err as Error).message });
        return;
      }
    }
    writeJson(res, 202, { ok: true, status: 'queued', kind: 'issue_comment' });
    return;
  }

  if (classified.kind === 'issue_edited') {
    if (tc) {
      try {
        await tc.workflow
          .getHandle(`issue-lifecycle:${classified.repo}#${classified.issueNumber}`)
          .signal(issueEditedSignal, {
            deliveryId: classified.deliveryId,
            author: classified.actor,
            actorTrusted: classified.trusted,
            title: classified.title,
            body: classified.body,
          });
      } catch (err) {
        if (!isWorkflowNotFoundError(err)) {
          params.recentDeliveries.delete(delivery);
          writeJson(res, 503, { error: 'temporal_unavailable', detail: (err as Error).message });
          return;
        }
      }
    }
    writeJson(res, 202, { ok: true, status: 'signaled', kind: 'issue_edited' });
    return;
  }

  if (classified.kind === 'issue_closed') {
    if (tc) {
      try {
        await tc.workflow
          .getHandle(`issue-lifecycle:${classified.repo}#${classified.issueNumber}`)
          .signal(issueClosedSignal);
      } catch (err) {
        if (!isWorkflowNotFoundError(err)) {
          params.recentDeliveries.delete(delivery);
          writeJson(res, 503, { error: 'temporal_unavailable', detail: (err as Error).message });
          return;
        }
      }
    }
    writeJson(res, 202, { ok: true, status: 'signaled', kind: 'issue_closed' });
    return;
  }

  // pr_signal routing
  const prLookup =
    deps.pullRequestLookup ??
    (async (repo: string, prNumber: number): Promise<PullRequestLookupResult | null> => {
      const token = await readTokenFromFile(deps.bulgasariReadTokenFile);
      const summary = await getPullRequestMetadata(repo, prNumber, token);
      return {
        number: summary.number,
        headRef: summary.headRef,
        headSha: summary.headSha,
        headRepoFullName: summary.headRepoFullName,
        defaultBranch: summary.baseRef,
      };
    });

  const signalTargetIssue = async (target: {
    issueNumber: number;
    prNumber?: number;
    branchName?: string;
    headSha?: string;
  }) => {
    if (!tc) return;
    await tc.workflow.signalWithStart(issueLifecycleWorkflow, {
      taskQueue: deps.controlTaskQueue,
      workflowId: `issue-lifecycle:${classified.repo}#${target.issueNumber}`,
      workflowIdReusePolicy: 'ALLOW_DUPLICATE',
      args: [
        {
          repo: classified.repo,
          issueNumber: target.issueNumber,
          defaultBranch: classified.defaultBranch ?? 'main',
          title: `Issue #${target.issueNumber}`,
          body: '',
          actor: classified.manual?.author ?? 'github',
          actorTrusted: classified.manual?.actorTrusted ?? false,
          projectOwner: profile.projectOwner,
          deliveryId: classified.deliveryId,
          triggerKind: 'pr_signal',
          prNumber: target.prNumber,
          branchName: target.branchName,
          headSha: target.headSha,
          builderTaskQueue,
          controlTaskQueue: deps.controlTaskQueue,
        },
      ],
      signal: prSignal,
      signalArgs: [
        {
          deliveryId: classified.deliveryId,
          prNumber: target.prNumber,
          headSha: target.headSha ?? classified.headSha,
          branchName: target.branchName,
          prClosed: classified.prClosed,
          manual: classified.manual ?? null,
          reactionKind: classified.reactionKind,
          reactionCommentId: classified.reactionCommentId,
        },
      ],
    });
  };

  if (classified.managedIssue !== undefined && classified.prNumber !== undefined) {
    try {
      await signalTargetIssue({
        issueNumber: classified.managedIssue,
        prNumber: classified.prNumber,
        branchName: classified.branchName,
        headSha: classified.headSha,
      });
    } catch (err) {
      params.recentDeliveries.delete(delivery);
      writeJson(res, 503, { error: 'temporal_unavailable', detail: (err as Error).message });
      return;
    }
    writeJson(res, 202, { ok: true, status: 'signaled', kind: 'pr_signal' });
    return;
  }

  if (classified.prNumber !== undefined && classified.managedIssue === undefined) {
    let prMeta: PullRequestLookupResult | null = null;
    try {
      prMeta = await prLookup(classified.repo, classified.prNumber);
    } catch (err) {
      params.recentDeliveries.delete(delivery);
      writeJson(res, 503, { error: 'pr_state_unavailable', detail: (err as Error).message });
      return;
    }
    const mappedIssue = prMeta ? parseIssueNumberFromManagedBranch(prMeta.headRef) : null;
    if (!prMeta || prMeta.headRepoFullName !== classified.repo || mappedIssue === null) {
      writeJson(res, 202, { ok: true, status: 'pull_request_not_managed' });
      return;
    }
    try {
      await signalTargetIssue({
        issueNumber: mappedIssue,
        prNumber: prMeta.number,
        branchName: prMeta.headRef,
        headSha: prMeta.headSha,
      });
    } catch (err) {
      params.recentDeliveries.delete(delivery);
      writeJson(res, 503, { error: 'temporal_unavailable', detail: (err as Error).message });
      return;
    }
    writeJson(res, 202, { ok: true, status: 'signaled', kind: 'pr_signal' });
    return;
  }

  if (classified.prNumbersFromCheck && classified.prNumbersFromCheck.length > 0) {
    let firstTransientErr: Error | null = null;
    for (const prNum of classified.prNumbersFromCheck) {
      try {
        const prMeta = await prLookup(classified.repo, prNum);
        const mappedIssue = prMeta ? parseIssueNumberFromManagedBranch(prMeta.headRef) : null;
        if (prMeta && prMeta.headRepoFullName === classified.repo && mappedIssue !== null) {
          await signalTargetIssue({
            issueNumber: mappedIssue,
            prNumber: prMeta.number,
            branchName: prMeta.headRef,
            headSha: prMeta.headSha,
          });
        }
      } catch (err) {
        if (!isWorkflowNotFoundError(err) && !firstTransientErr) {
          firstTransientErr = err instanceof Error ? err : new Error(String(err));
        }
      }
    }
    if (firstTransientErr) {
      params.recentDeliveries.delete(delivery);
      writeJson(res, 503, { error: 'temporal_unavailable', detail: firstTransientErr.message });
      return;
    }
    writeJson(res, 202, { ok: true, status: 'signaled_checks', kind: 'pr_signal' });
    return;
  }

  // Fallback for push to default branch, SHA-only status, or check_* with empty pull_requests[]:
  // Signal all active issue-lifecycle workflows belonging to this repository.
  if (tc && typeof tc.workflow.list === 'function') {
    const prefix = `issue-lifecycle:${classified.repo}#`;
    try {
      let firstSweepErr: Error | null = null;
      for await (const wf of tc.workflow.list({
        query: 'WorkflowType = "issueLifecycleWorkflow" AND ExecutionStatus = "Running"',
      })) {
        if (wf.workflowId.startsWith(prefix)) {
          try {
            await tc.workflow.getHandle(wf.workflowId).signal(prSignal, {
              deliveryId: classified.deliveryId,
              headSha: classified.headSha,
            });
          } catch (err) {
            if (!isWorkflowNotFoundError(err) && !firstSweepErr) {
              firstSweepErr = err instanceof Error ? err : new Error(String(err));
            }
          }
        }
      }
      if (firstSweepErr) {
        throw firstSweepErr;
      }
    } catch (err) {
      params.recentDeliveries.delete(delivery);
      writeJson(res, 503, { error: 'temporal_unavailable', detail: (err as Error).message });
      return;
    }
  }
  writeJson(res, 202, { ok: true, status: 'swept_running_workflows', kind: 'pr_signal' });
}

export function createWebhookServer(deps: WebhookServerDeps): http.Server {
  if (!deps.webhookSecret) {
    throw new Error('webhookSecret must be configured for agent-webhook');
  }

  const webhooks = new Webhooks({ secret: deps.webhookSecret });
  registerWebhookHandlers(webhooks, deps);
  const haechiMiddleware = createNodeMiddleware(webhooks, { path: '/webhooks/github' });

  const bulgasariWebhooks = deps.bulgasariWebhookSecret
    ? new Webhooks({ secret: deps.bulgasariWebhookSecret })
    : null;
  const recentDeliveries = new Set<string>();

  return http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url ?? '/', 'http://localhost');
      if (req.method === 'GET' && reqUrl.pathname === '/healthz') {
        writeJson(res, 200, {
          status: 'ok',
          role: 'agent-webhook',
          repos: [...deps.projectOwnerMap.keys()],
          bulgasariEnabled: Boolean(bulgasariWebhooks),
        });
        return;
      }

      if (reqUrl.pathname === BULGASARI_WEBHOOK_PATH && bulgasariWebhooks) {
        await handleBulgasariWebhookRequest({
          req,
          res,
          webhooks: bulgasariWebhooks,
          deps,
          recentDeliveries,
        });
        return;
      }

      const handled = await haechiMiddleware(req, res);
      if (!handled && !res.writableEnded) {
        writeJson(res, 404, { error: 'not found' });
      }
    } catch (err) {
      console.error('[agent-webhook] unhandled request error:', err);
      if (!res.headersSent) {
        writeJson(res, 500, { error: 'internal_error' });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });
}

async function connectTemporalClient(address: string, namespace: string): Promise<Client> {
  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      const connection = await Connection.connect({ address });
      return new Client({ connection, namespace });
    } catch (err) {
      if (attempt >= 30) throw err;
      await new Promise((r) => setTimeout(r, Math.min(5000, attempt * 1000)));
    }
  }
}

export async function startWebhookServerFromEnv(): Promise<void> {
  const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const profilesDir = process.env.PROFILES_DIR ?? path.join(pkgRoot, 'profiles');
  const profiles = await loadAllRepoProfiles(profilesDir);
  const projectOwnerMap = new Map<string, string>();
  for (const [slug, profile] of profiles) {
    projectOwnerMap.set(slug, profile.projectOwner);
  }

  const port = Number.parseInt(process.env.WEBHOOK_PORT ?? '8080', 10);
  const temporalAddress = process.env.TEMPORAL_ADDRESS ?? 'temporal.agent-control.svc:7233';
  const namespace = process.env.TEMPORAL_NAMESPACE ?? 'default';
  const controlTaskQueue = process.env.CONTROL_TASK_QUEUE ?? 'agent-control';
  const sandboxTaskQueue = process.env.SANDBOX_TASK_QUEUE ?? 'haechi-sandbox';
  const builderTaskQueue = process.env.BUILDER_TASK_QUEUE ?? 'bulgasari-builder';

  let webhookSecret = process.env.GITHUB_WEBHOOK_SECRET ?? '';
  if (!webhookSecret && process.env.GITHUB_WEBHOOK_SECRET_FILE) {
    webhookSecret = await fs
      .readFile(process.env.GITHUB_WEBHOOK_SECRET_FILE, 'utf8')
      .then((s) => s.trim());
  }

  let bulgasariWebhookSecret = process.env.BULGASARI_WEBHOOK_SECRET ?? '';
  if (!bulgasariWebhookSecret && process.env.BULGASARI_WEBHOOK_SECRET_FILE) {
    bulgasariWebhookSecret = await fs
      .readFile(process.env.BULGASARI_WEBHOOK_SECRET_FILE, 'utf8')
      .then((s) => s.trim())
      .catch(() => '');
  }

  const temporalClient = await connectTemporalClient(temporalAddress, namespace);
  const server = createWebhookServer({
    webhookSecret,
    bulgasariWebhookSecret: bulgasariWebhookSecret || undefined,
    controlTaskQueue,
    sandboxTaskQueue,
    builderTaskQueue,
    projectOwnerMap,
    profiles,
    temporalClient,
    bulgasariReadTokenFile: process.env.BULGASARI_GITHUB_READ_TOKEN_FILE,
  });

  await new Promise<void>((resolve) => server.listen(port, '0.0.0.0', resolve));
  console.log(
    `[agent-webhook] listening on :${port} (bulgasari=${Boolean(bulgasariWebhookSecret)})`,
  );
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  startWebhookServerFromEnv().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
