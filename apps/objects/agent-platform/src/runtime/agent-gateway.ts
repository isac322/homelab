import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client, Connection } from '@temporalio/client';
import { loadAllRepoProfiles } from '../config/profiles.js';
import { closedSignal, mentionSignal, prReviewWorkflow, synchronizeSignal } from '../workflows/pr-review.js';
import type { ShadowReport } from './control-worker.js';
import {
  isBotLogin,
  listOpenPullRequests,
  OPEN_PULLS_PAGE_SIZE,
  readTokenFromFile,
} from './github.js';
import { createS3JsonStore, loadS3ConfigFromEnv, type JsonObjectStore } from './s3.js';

export interface WebhookSecurityCheckResult {
  valid: boolean;
  reason?: string;
}

export function verifyGitHubSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secret: string,
): WebhookSecurityCheckResult {
  if (!secret) {
    return { valid: false, reason: 'webhook secret unconfigured' };
  }
  if (!signatureHeader || !signatureHeader.startsWith('sha256=')) {
    return { valid: false, reason: 'missing sha256 signature' };
  }
  const digest = `sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`;
  const actualBuf = Buffer.from(signatureHeader, 'utf8');
  const expectedBuf = Buffer.from(digest, 'utf8');
  if (actualBuf.length !== expectedBuf.length) {
    return { valid: false, reason: 'signature length mismatch' };
  }
  if (!crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    return { valid: false, reason: 'signature mismatch' };
  }
  return { valid: true };
}

export interface ParsedWebhookDispatch {
  accepted: boolean;
  reason: string;
  workflowId?: string;
  repo?: string;
  prNumber?: number;
  signalType?: 'synchronize' | 'mention' | 'closed' | 'ignored';
  baseSha?: string;
  headSha?: string;
  isBotAuthor?: boolean;
  isDependabot?: boolean;
  mentionAuthor?: string;
  mentionBody?: string;
  mentionCommentId?: number;
}

/**
 * Decision D4 Option B fix:
 * Never trust caller-supplied `is_author` booleans or unverified comment flags on `pull_request_review_comment`.
 * Derive PR authorship strictly from GitHub's canonical `pull_request.user.login` vs `comment.user.login`,
 * and require explicit `@haechibot` mention or PR author match for `pull_request_review_comment`.
 */
export function evaluateGitHubWebhook(
  eventType: string,
  payload: Record<string, unknown>,
  projectOwnerMap: Map<string, string>,
): ParsedWebhookDispatch {
  const repoObj = payload.repository as { full_name?: string } | undefined;
  const repo = repoObj?.full_name;
  if (!repo || !projectOwnerMap.has(repo)) {
    return { accepted: false, reason: `unregistered repository: ${repo ?? 'unknown'}` };
  }

  const projectOwner = projectOwnerMap.get(repo)!;

  if (eventType === 'pull_request') {
    const action = String(payload.action ?? '');
    const pr = payload.pull_request as
      | {
          number?: number;
          draft?: boolean;
          state?: string;
          base?: { sha?: string };
          head?: { sha?: string };
          user?: { login?: string; type?: string };
        }
      | undefined;

    if (!pr?.number) {
      return { accepted: false, reason: 'missing pull_request number' };
    }
    if (action === 'closed') {
      return {
        accepted: true,
        reason: 'pull_request.closed',
        workflowId: `pr-review:${repo}#${pr.number}`,
        repo,
        prNumber: pr.number,
        signalType: 'closed',
        baseSha: pr.base?.sha ?? '',
        headSha: pr.head?.sha ?? '',
      };
    }
    if (!pr.base?.sha || !pr.head?.sha) {
      return { accepted: false, reason: 'missing pull_request SHA fields' };
    }
    if (!['opened', 'reopened', 'ready_for_review', 'synchronize'].includes(action)) {
      return { accepted: false, reason: `ignored pull_request action=${action}` };
    }
    if (pr.draft || pr.state !== 'open') {
      return { accepted: false, reason: 'draft or non-open pull_request ignored' };
    }

    const authorLogin = pr.user?.login ?? 'unknown';
    return {
      accepted: true,
      reason: `pull_request.${action}`,
      workflowId: `pr-review:${repo}#${pr.number}`,
      repo,
      prNumber: pr.number,
      signalType: 'synchronize',
      baseSha: pr.base.sha,
      headSha: pr.head.sha,
      isBotAuthor: pr.user?.type === 'Bot' || isBotLogin(authorLogin),
      isDependabot: authorLogin.toLowerCase().includes('dependabot'),
    };
  }

  if (eventType === 'pull_request_review_comment' || eventType === 'issue_comment') {
    const action = String(payload.action ?? '');
    if (action !== 'created') {
      return { accepted: false, reason: `ignored ${eventType} action=${action}` };
    }

    const comment = payload.comment as
      | { id?: number; body?: string; user?: { login?: string; type?: string } }
      | undefined;
    const pr = (payload.pull_request ??
      (payload.issue as { pull_request?: unknown } | undefined)) as
      | {
          number?: number;
          base?: { sha?: string };
          head?: { sha?: string };
          user?: { login?: string; type?: string };
        }
      | undefined;

    const issueObj = payload.issue as
      | { number?: number; pull_request?: unknown; user?: { login?: string } }
      | undefined;
    const prNumber = pr?.number ?? (issueObj?.pull_request ? issueObj.number : undefined);
    if (!prNumber || !comment?.id) {
      return { accepted: false, reason: 'comment does not target a pull request' };
    }

    const commenter = comment.user?.login ?? '';
    const body = comment.body ?? '';
    const prAuthor = pr?.user?.login ?? issueObj?.user?.login ?? '';
    // D4 fix: ignore any spoofed `payload.is_author` field; compute strictly from verified logins + @haechibot mention.
    const mentionsHaechi = /(?:^|\s)@haechibot\b/i.test(body);
    const isCommenterPrAuthor = commenter.length > 0 && commenter === prAuthor;
    const isCommenterOwner = commenter === projectOwner;

    if (!mentionsHaechi) {
      return { accepted: false, reason: 'comment does not mention @haechibot' };
    }
    if (isBotLogin(commenter)) {
      return { accepted: false, reason: 'ignored bot comment to prevent loop' };
    }
    if (!isCommenterOwner && !isCommenterPrAuthor) {
      return {
        accepted: false,
        reason: `D4 guard: commenter "${commenter}" is neither PR author nor project owner`,
      };
    }

    return {
      accepted: true,
      reason: `${eventType}.mention`,
      workflowId: `pr-review:${repo}#${prNumber}`,
      repo,
      prNumber,
      signalType: 'mention',
      baseSha: pr?.base?.sha ?? '',
      headSha: pr?.head?.sha ?? '',
      isBotAuthor: isBotLogin(prAuthor),
      isDependabot: prAuthor.toLowerCase().includes('dependabot'),
      mentionAuthor: commenter,
      mentionBody: body,
      mentionCommentId: comment.id,
    };
  }

  return { accepted: false, reason: `unhandled event=${eventType}` };
}

async function readRawBody(req: http.IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new Error('Payload too large');
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function renderShadowDashboardHtml(reports: ShadowReport[]): string {
  const rows = reports
    .map(
      (r) => `<tr>
<td><code>${escapeHtml(r.repo)}#${r.prNumber}</code><br><small>${escapeHtml(r.headSha.slice(0, 8))} (R${r.round})</small></td>
<td><strong>${escapeHtml(r.verdictEvent)}</strong></td>
<td>${r.blockingCount} / ${r.nonBlockingCount}</td>
<td><code>${escapeHtml(r.modelSummary)}</code></td>
<td>${escapeHtml(r.summary)}</td>
<td>${r.legacyHaechiReviews.length} legacy</td>
<td><small>${escapeHtml(r.recordedAt)}</small></td>
</tr>`,
    )
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Homelab Agent Platform — Shadow Mode</title>
<style>
body { font-family: system-ui, sans-serif; margin: 2rem; background: #0f1419; color: #e6edf3; }
h1 { margin-bottom: 0.25rem; }
.meta { color: #8b949e; margin-bottom: 1.5rem; }
table { width: 100%; border-collapse: collapse; font-size: 0.9rem; }
th, td { border-bottom: 1px solid #30363d; padding: 0.65rem 0.75rem; text-align: left; vertical-align: top; }
th { color: #8b949e; font-weight: 600; }
code { background: #161b22; padding: 0.15rem 0.35rem; border-radius: 4px; }
</style>
</head>
<body>
<h1>haechibot Live Shadow Dashboard</h1>
<p class="meta">Shadow Mode enabled (0 GitHub writes) · ${reports.length} recorded report(s) · <a href="/shadow/reports" style="color:#58a6ff">JSON API</a></p>
<table>
<thead><tr><th>PR</th><th>Verdict</th><th>Block / Non-Block</th><th>Model Scope</th><th>Summary</th><th>Legacy</th><th>Recorded At</th></tr></thead>
<tbody>${rows || '<tr><td colspan="7">No shadow reports recorded yet.</td></tr>'}</tbody>
</table>
</body>
</html>`;
}

export interface AgentGatewayDeps {
  port: number;
  shadowMode: boolean;
  webhookSecret: string;
  controlTaskQueue: string;
  sandboxTaskQueue: string;
  projectOwnerMap: Map<string, string>;
  store: JsonObjectStore | null;
  temporalClient: Pick<Client, 'workflow'> | null;
  triggerPullRequestShadow(params: {
    repo: string;
    prNumber: number;
    baseSha: string;
    headSha: string;
    isBotAuthor: boolean;
    isDependabot: boolean;
    normalDebounceMs?: number;
  }): Promise<{ workflowId: string }>;
}

export function createAgentGatewayServer(deps: AgentGatewayDeps): http.Server {
  return http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://localhost');
    const pathname = reqUrl.pathname;

    if (req.method === 'GET' && pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'ok',
          role: 'agent-gateway',
          shadowMode: deps.shadowMode,
          repos: [...deps.projectOwnerMap.keys()],
        }),
      );
      return;
    }

    if (req.method === 'GET' && (pathname === '/' || pathname === '/shadow/reports')) {
      try {
        const reports: ShadowReport[] = [];
        if (deps.store) {
          const keys = await deps.store.listKeys('shadow-reports/', 100);
          for (const key of keys.slice(-30).reverse()) {
            const item = await deps.store.getJson<ShadowReport>(key);
            if (item) reports.push(item);
          }
          reports.sort((a, b) => b.recordedAt.localeCompare(a.recordedAt));
        }

        if (pathname === '/') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(renderShadowDashboardHtml(reports));
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ shadowMode: deps.shadowMode, count: reports.length, reports }, null, 2));
        }
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: (err as Error).message }));
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/shadow/trigger') {
      try {
        const raw = await readRawBody(req);
        const body = JSON.parse(raw.toString('utf8')) as {
          repo?: string;
          prNumber?: number;
          normalDebounceMs?: number;
        };
        if (!body.repo || !body.prNumber || !deps.projectOwnerMap.has(body.repo)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'registered repo and prNumber required' }));
          return;
        }
        const token = await readTokenFromFile(process.env.GITHUB_TOKEN_FILE);
        const { getPullRequestSnapshot } = await import('./github.js');
        const snap = await getPullRequestSnapshot(body.repo, body.prNumber, token);
        const out = await deps.triggerPullRequestShadow({
          repo: body.repo,
          prNumber: snap.number,
          baseSha: snap.baseSha,
          headSha: snap.headSha,
          isBotAuthor: snap.isBotAuthor,
          isDependabot: snap.isDependabot,
          normalDebounceMs: body.normalDebounceMs ?? 2000,
        });
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'triggered', workflowId: out.workflowId, headSha: snap.headSha }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: (err as Error).message }));
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/webhooks/github') {
      try {
        const raw = await readRawBody(req);
        const sig = req.headers['x-hub-signature-256'];
        const check = verifyGitHubSignature(
          raw,
          Array.isArray(sig) ? sig[0] : sig,
          deps.webhookSecret,
        );
        if (!check.valid) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'bad_signature', reason: check.reason }));
          return;
        }

        const eventHeader = req.headers['x-github-event'];
        const eventType = Array.isArray(eventHeader) ? eventHeader[0] ?? '' : eventHeader ?? '';
        const payload = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        const dispatch = evaluateGitHubWebhook(eventType, payload, deps.projectOwnerMap);

        if (!dispatch.accepted || !dispatch.repo || !dispatch.prNumber) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'ignored', reason: dispatch.reason }));
          return;
        }

        if (deps.temporalClient && dispatch.signalType === 'synchronize' && dispatch.headSha) {
          await deps.temporalClient.workflow.signalWithStart(prReviewWorkflow, {
            taskQueue: deps.controlTaskQueue,
            workflowId: dispatch.workflowId!,
            args: [
              {
                repo: dispatch.repo,
                prNumber: dispatch.prNumber,
                baseSha: dispatch.baseSha ?? '',
                headSha: dispatch.headSha,
                isBotAuthor: Boolean(dispatch.isBotAuthor),
                isDependabot: Boolean(dispatch.isDependabot),
                sandboxTaskQueue: deps.sandboxTaskQueue,
                shadowMode: deps.shadowMode,
              },
            ],
            signal: synchronizeSignal,
            signalArgs: [
              {
                baseSha: dispatch.baseSha ?? '',
                headSha: dispatch.headSha,
              },
            ],
          });
        } else if (deps.temporalClient && dispatch.signalType === 'mention') {
          await deps.temporalClient.workflow.signalWithStart(prReviewWorkflow, {
            taskQueue: deps.controlTaskQueue,
            workflowId: dispatch.workflowId!,
            args: [
              {
                repo: dispatch.repo,
                prNumber: dispatch.prNumber,
                baseSha: dispatch.baseSha ?? '',
                headSha: dispatch.headSha ?? '',
                isBotAuthor: Boolean(dispatch.isBotAuthor),
                isDependabot: Boolean(dispatch.isDependabot),
                sandboxTaskQueue: deps.sandboxTaskQueue,
                shadowMode: deps.shadowMode,
              },
            ],
            signal: mentionSignal,
            signalArgs: [
              {
                commentId: dispatch.mentionCommentId ?? 0,
                author: dispatch.mentionAuthor ?? '',
                body: dispatch.mentionBody ?? '',
                targetHeadSha: dispatch.headSha,
              },
            ],
          });
        } else if (deps.temporalClient && dispatch.signalType === 'closed') {
          try {
            await deps.temporalClient.workflow
              .getHandle(dispatch.workflowId!)
              .signal(closedSignal);
          } catch (err) {
            console.warn(
              `[agent-gateway] ignoring closed signal error for ${dispatch.workflowId}: ${(err as Error).message}`,
            );
          }
        }

        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'accepted', workflowId: dispatch.workflowId, reason: dispatch.reason }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: (err as Error).message }));
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
}

export interface ClosedTrackedPr {
  mapKey: string;
  prNumber: number;
  workflowId: string;
}

export function findClosedTrackedPrKeys(
  repo: string,
  seen: Readonly<Record<string, string>>,
  openPullNumbers: ReadonlySet<number>,
  pageTruncated = false,
): ClosedTrackedPr[] {
  if (pageTruncated) {
    return [];
  }
  const prefix = `${repo}#`;
  const closed: ClosedTrackedPr[] = [];
  for (const mapKey of Object.keys(seen)) {
    if (!mapKey.startsWith(prefix)) continue;
    const numStr = mapKey.slice(prefix.length);
    const prNumber = Number.parseInt(numStr, 10);
    if (!Number.isInteger(prNumber) || String(prNumber) !== numStr) continue;
    if (!openPullNumbers.has(prNumber)) {
      closed.push({
        mapKey,
        prNumber,
        workflowId: `pr-review:${repo}#${prNumber}`,
      });
    }
  }
  return closed;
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

export async function startAgentGatewayFromEnv(): Promise<void> {
  const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const profilesDir = process.env.PROFILES_DIR ?? path.join(pkgRoot, 'profiles');
  const profiles = await loadAllRepoProfiles(profilesDir);
  const projectOwnerMap = new Map<string, string>();
  for (const [slug, profile] of profiles) {
    projectOwnerMap.set(slug, profile.projectOwner);
  }

  const port = Number.parseInt(process.env.GATEWAY_PORT ?? '8080', 10);
  const shadowMode = (process.env.SHADOW_MODE ?? 'true').toLowerCase() !== 'false';
  const temporalAddress = process.env.TEMPORAL_ADDRESS ?? 'temporal.agent-control.svc:7233';
  const namespace = process.env.TEMPORAL_NAMESPACE ?? 'default';
  const controlTaskQueue = process.env.CONTROL_TASK_QUEUE ?? 'agent-control';
  const sandboxTaskQueue = process.env.SANDBOX_TASK_QUEUE ?? 'haechi-sandbox';

  let webhookSecret = process.env.GITHUB_WEBHOOK_SECRET ?? '';
  if (!webhookSecret && process.env.GITHUB_WEBHOOK_SECRET_FILE) {
    webhookSecret = await fs
      .readFile(process.env.GITHUB_WEBHOOK_SECRET_FILE, 'utf8')
      .then((s) => s.trim())
      .catch(() => '');
  }

  let store: JsonObjectStore | null = null;
  try {
    store = createS3JsonStore(await loadS3ConfigFromEnv());
  } catch (err) {
    console.warn(`[agent-gateway] S3 store disabled: ${(err as Error).message}`);
  }

  const temporalClient = await connectTemporalClient(temporalAddress, namespace);

  const triggerPullRequestShadow = async (params: {
    repo: string;
    prNumber: number;
    baseSha: string;
    headSha: string;
    isBotAuthor: boolean;
    isDependabot: boolean;
    normalDebounceMs?: number;
  }): Promise<{ workflowId: string }> => {
    const workflowId = `pr-review:${params.repo}#${params.prNumber}`;
    await temporalClient.workflow.signalWithStart(prReviewWorkflow, {
      taskQueue: controlTaskQueue,
      workflowId,
      args: [
        {
          repo: params.repo,
          prNumber: params.prNumber,
          baseSha: params.baseSha,
          headSha: params.headSha,
          isBotAuthor: params.isBotAuthor,
          isDependabot: params.isDependabot,
          normalDebounceMs: params.normalDebounceMs ?? 5000,
          sandboxTaskQueue,
          shadowMode,
        },
      ],
      signal: synchronizeSignal,
      signalArgs: [
        {
          baseSha: params.baseSha,
          headSha: params.headSha,
        },
      ],
    });
    return { workflowId };
  };

  const server = createAgentGatewayServer({
    port,
    shadowMode,
    webhookSecret,
    controlTaskQueue,
    sandboxTaskQueue,
    projectOwnerMap,
    store,
    temporalClient,
    triggerPullRequestShadow,
  });

  await new Promise<void>((resolve) => server.listen(port, '0.0.0.0', resolve));
  console.log(`[agent-gateway] listening on :${port} (shadowMode=${shadowMode})`);

  if ((process.env.SHADOW_POLL_ENABLED ?? 'true').toLowerCase() !== 'false') {
    const pollIntervalMs = Number.parseInt(process.env.SHADOW_POLL_INTERVAL_MS ?? '60000', 10);
    const backfillLimit = Number.parseInt(process.env.SHADOW_STARTUP_BACKFILL_LIMIT ?? '2', 10);
    const etagCache = new Map<string, string>();
    const seenKey = 'shadow-state/seen.json';

    const runPoll = async (isStartup: boolean): Promise<void> => {
      try {
        const token = await readTokenFromFile(process.env.GITHUB_TOKEN_FILE);
        const seen = (store ? await store.getJson<Record<string, string>>(seenKey) : null) ?? {};
        let startedCount = 0;
        let seenDirty = false;

        for (const repo of projectOwnerMap.keys()) {
          const { notModified, etag, pulls } = await listOpenPullRequests(
            repo,
            token,
            isStartup ? undefined : etagCache.get(repo),
          );
          if (etag) etagCache.set(repo, etag);
          if (notModified) continue;

          const openPullNumbers = new Set(pulls.map((p) => p.number));
          const closedEntries = findClosedTrackedPrKeys(
            repo,
            seen,
            openPullNumbers,
            pulls.length >= OPEN_PULLS_PAGE_SIZE,
          );
          for (const entry of closedEntries) {
            try {
              await temporalClient.workflow.getHandle(entry.workflowId).signal(closedSignal);
            } catch (err) {
              console.warn(
                `[agent-gateway] shadow poller close signal skipped for ${entry.workflowId}: ${(err as Error).message}`,
              );
            }
            delete seen[entry.mapKey];
            seenDirty = true;
            console.log(`[agent-gateway] shadow poller closed ${entry.mapKey} -> ${entry.workflowId}`);
          }

          for (const pr of pulls) {
            if (pr.draft || pr.state !== 'open') continue;
            const mapKey = `${repo}#${pr.number}`;
            if (seen[mapKey] === pr.headSha) continue;

            if (isStartup && startedCount >= backfillLimit) {
              // Mark excess backlog seen on startup so only `backfillLimit` run immediately, while live new updates still trigger.
              seen[mapKey] = pr.headSha;
              seenDirty = true;
              continue;
            }

            await triggerPullRequestShadow({
              repo,
              prNumber: pr.number,
              baseSha: pr.baseSha,
              headSha: pr.headSha,
              isBotAuthor: pr.isBotAuthor,
              isDependabot: pr.isDependabot,
              normalDebounceMs: 3000,
            });
            seen[mapKey] = pr.headSha;
            seenDirty = true;
            startedCount += 1;
            console.log(`[agent-gateway] shadow poller dispatched ${mapKey}@${pr.headSha.slice(0, 8)}`);
          }
        }

        if (seenDirty && store) {
          await store.putJson(seenKey, seen);
        }
      } catch (err) {
        console.warn(`[agent-gateway] shadow poll error: ${(err as Error).message}`);
      }
    };

    void runPoll(true);
    setInterval(() => void runPoll(false), pollIntervalMs);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  startAgentGatewayFromEnv().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
