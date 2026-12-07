import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Webhooks, createNodeMiddleware } from '@octokit/webhooks';
import { Client, Connection } from '@temporalio/client';
import { loadAllRepoProfiles } from '../config/profiles.js';
import {
  closedSignal,
  draftSignal,
  mentionSignal,
  prReviewWorkflow,
  synchronizeSignal,
} from '../workflows/pr-review.js';
import { isBotLogin } from './github.js';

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

export interface WebhookServerDeps {
  port: number;
  shadowMode: boolean;
  webhookSecret: string;
  controlTaskQueue: string;
  sandboxTaskQueue: string;
  projectOwnerMap: ReadonlyMap<string, string>;
  temporalClient: Pick<Client, 'workflow'> | null;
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
          isDependabot: params.prAuthor.toLowerCase().includes('dependabot'),
          sandboxTaskQueue: deps.sandboxTaskQueue,
          shadowMode: deps.shadowMode,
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
        user?: { login?: string; type?: string } | null;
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
    const authorLogin = pr.user?.login ?? 'unknown';
    await deps.temporalClient.workflow.signalWithStart(prReviewWorkflow, {
      taskQueue: deps.controlTaskQueue,
      workflowId: `pr-review:${repo}#${pr.number}`,
      args: [
        {
          repo,
          prNumber: pr.number,
          baseSha: pr.base.sha,
          headSha: pr.head.sha,
          isDependabot: authorLogin.toLowerCase().includes('dependabot'),
          sandboxTaskQueue: deps.sandboxTaskQueue,
          shadowMode: deps.shadowMode,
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

export function createWebhookServer(deps: WebhookServerDeps): http.Server {
  if (!deps.webhookSecret) {
    throw new Error('webhookSecret must be configured for agent-webhook');
  }

  const webhooks = new Webhooks({ secret: deps.webhookSecret });
  registerWebhookHandlers(webhooks, deps);

  const middleware = createNodeMiddleware(webhooks, { path: '/webhooks/github' });

  return http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://localhost');
    if (req.method === 'GET' && reqUrl.pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'ok',
          role: 'agent-webhook',
          shadowMode: deps.shadowMode,
          repos: [...deps.projectOwnerMap.keys()],
        }),
      );
      return;
    }

    const handled = await middleware(req, res);
    if (!handled && !res.writableEnded) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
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
  const shadowMode = (process.env.SHADOW_MODE ?? 'false').toLowerCase() === 'true';
  const temporalAddress = process.env.TEMPORAL_ADDRESS ?? 'temporal.agent-control.svc:7233';
  const namespace = process.env.TEMPORAL_NAMESPACE ?? 'default';
  const controlTaskQueue = process.env.CONTROL_TASK_QUEUE ?? 'agent-control';
  const sandboxTaskQueue = process.env.SANDBOX_TASK_QUEUE ?? 'haechi-sandbox';

  let webhookSecret = process.env.GITHUB_WEBHOOK_SECRET ?? '';
  if (!webhookSecret && process.env.GITHUB_WEBHOOK_SECRET_FILE) {
    webhookSecret = await fs
      .readFile(process.env.GITHUB_WEBHOOK_SECRET_FILE, 'utf8')
      .then((s) => s.trim());
  }

  const temporalClient = await connectTemporalClient(temporalAddress, namespace);
  const server = createWebhookServer({
    port,
    shadowMode,
    webhookSecret,
    controlTaskQueue,
    sandboxTaskQueue,
    projectOwnerMap,
    temporalClient,
  });

  await new Promise<void>((resolve) => server.listen(port, '0.0.0.0', resolve));
  console.log(`[agent-webhook] listening on :${port} (shadowMode=${shadowMode})`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  startWebhookServerFromEnv().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
