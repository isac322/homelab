import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  computeFindingFingerprint,
  extractFindingMarkers,
  extractWaivedFingerprints,
  formatWaivedMarker,
  type FindingSeverity,
  type FindingSide,
  type IncrementalDiffScope,
  type LineRange,
  type NormalizedThreadAction,
  type OpenBlockingThreadRef,
} from '../context-pack/r2-policy.js';
import { isDocOrLockfilePath } from '../context-pack/review-tier.js';
import { runHardenedGit, withRepoLock } from '../gateway/git-exec.js';
import { restoreReviewPack, reviewCache, saveReviewPack } from './review-cache.js';
import {
  GITHUB_API_BASE,
  executeGraphql,
  fetchPaginatedJson,
  githubHeaders,
  isBotAccountLogin,
  sameLogin,
} from '../gateway/github-http.js';
import type {
  PrReviewThreadSummary,
  ReviewThreadCommentSummary,
  ThreadlessFindingRef,
} from '../workflows/types.js';

const execFileAsync = promisify(execFile);

const MAX_DIFF_SCAN_BYTES = 512 * 1024;
const MAX_PATCH_ID_COMMITS = 100;
const MAX_COMMENT_BODY_CHARS = 2_000;
const PERMISSION_CACHE_TTL_MS = 10 * 60 * 1000;

export async function readTokenFromFile(tokenFile?: string): Promise<string> {
  if (tokenFile === undefined && process.env.GITHUB_TOKEN && process.env.GITHUB_TOKEN.trim().length > 0) {
    return process.env.GITHUB_TOKEN.trim();
  }
  const resolvedPath = tokenFile ?? process.env.GITHUB_TOKEN_FILE ?? '/run/agent-platform/github/token';
  const raw = await fs.readFile(resolvedPath, 'utf8');
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`GitHub token file "${resolvedPath}" is empty`);
  }
  return trimmed;
}

export interface PullRequestSummary {
  nodeId: string;
  number: number;
  state: string;
  draft: boolean;
  authorLogin: string;
  baseSha: string;
  headSha: string;
  baseRef: string;
  headRef: string;
  headRepoFullName: string;
}

export function isBotLogin(login: string): boolean {
  const lower = login.toLowerCase();
  return lower.endsWith('[bot]') || lower === 'dependabot' || lower === 'bulgasaribot' || lower === 'haechibot';
}

export async function getPullRequestMetadata(
  repo: string,
  prNumber: number,
  token: string,
): Promise<PullRequestSummary> {
  const prRes = await fetch(`${GITHUB_API_BASE}/repos/${repo}/pulls/${prNumber}`, {
    headers: githubHeaders(token),
  });
  if (!prRes.ok) {
    throw new Error(`GitHub getPullRequest(${repo}#${prNumber}) HTTP ${prRes.status}`);
  }
  const pr = (await prRes.json()) as {
    node_id?: string;
    number: number;
    state: string;
    draft: boolean;
    user: { login: string; type?: string };
    base: { sha: string; ref: string };
    head: { sha: string; ref: string; repo?: { full_name?: string } | null };
  };

  const authorLogin = pr.user?.login ?? 'unknown';
  return {
    nodeId: pr.node_id ?? '',
    number: pr.number,
    state: pr.state,
    draft: Boolean(pr.draft),
    authorLogin,
    baseSha: pr.base.sha,
    headSha: pr.head.sha,
    baseRef: pr.base.ref,
    headRef: pr.head.ref,
    headRepoFullName: pr.head.repo?.full_name ?? '',
  };
}

export interface RestPullReview {
  id: number;
  state?: string;
  commit_id?: string;
  html_url?: string;
  body?: string;
  submitted_at?: string;
  user?: { login?: string };
}

export async function listPullReviewsPaginated(
  repo: string,
  prNumber: number,
  token: string,
): Promise<RestPullReview[]> {
  return fetchPaginatedJson<RestPullReview>(
    `${GITHUB_API_BASE}/repos/${repo}/pulls/${prNumber}/reviews?per_page=100`,
    token,
    `listPullReviews(${repo}#${prNumber})`,
  );
}

interface RestIssueComment {
  id: number;
  body?: string;
  created_at?: string;
  user?: { login?: string; type?: string };
}

export async function listIssueCommentsPaginated(
  repo: string,
  prNumber: number,
  token: string,
): Promise<RestIssueComment[]> {
  return fetchPaginatedJson<RestIssueComment>(
    `${GITHUB_API_BASE}/repos/${repo}/issues/${prNumber}/comments?per_page=100`,
    token,
    `listIssueComments(${repo}#${prNumber})`,
  );
}

const permissionCache = new Map<string, { isMaintainer: boolean; expiresAt: number }>();

export class GitHubTransientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitHubTransientError';
  }
}

export async function isMaintainerLogin(
  repo: string,
  login: string,
  projectOwner: string,
  token: string,
  options?: { throwOnTransient?: boolean },
): Promise<boolean> {
  if (!login) return false;
  if (isBotLogin(login)) return false;
  if (sameLogin(login, projectOwner)) return true;

  const cacheKey = `${repo}:${login.toLowerCase()}`;
  const now = Date.now();
  const cached = permissionCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.isMaintainer;
  }

  let isMaintainer = false;
  let shouldCache = false;
  let transientErr: string | null = null;
  try {
    const res = await fetch(
      `${GITHUB_API_BASE}/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`,
      { headers: githubHeaders(token) },
    );
    if (res.ok) {
      const payload = (await res.json()) as { permission?: string };
      isMaintainer =
        payload.permission === 'admin' ||
        payload.permission === 'maintain' ||
        payload.permission === 'write';
      shouldCache = true;
    } else if (res.status === 404) {
      shouldCache = true;
    } else if (res.status >= 500 || res.status === 429) {
      transientErr = `collaborator permission HTTP ${res.status}`;
    } else {
      transientErr = `collaborator permission unexpected HTTP ${res.status}`;
    }
  } catch (err) {
    shouldCache = false;
    transientErr = (err as Error).message;
  }

  if (shouldCache) {
    permissionCache.set(cacheKey, { isMaintainer, expiresAt: now + PERMISSION_CACHE_TTL_MS });
  } else if (transientErr && options?.throwOnTransient) {
    throw new GitHubTransientError(transientErr);
  }
  return isMaintainer;
}

export function clearPermissionCache(): void {
  permissionCache.clear();
}

interface GraphqlCommentNode {
  author?: { login?: string | null } | null;
  body?: string | null;
  createdAt?: string | null;
}

interface GraphqlReviewThreadNode {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path?: string | null;
  line?: number | null;
  originalLine?: number | null;
  diffSide?: 'RIGHT' | 'LEFT' | null;
  resolvedBy?: { login?: string | null } | null;
  comments: {
    pageInfo?: { hasNextPage: boolean; endCursor?: string | null };
    nodes: GraphqlCommentNode[];
  };
}

export interface RawGraphqlThread {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string | null;
  line: number | null;
  side: FindingSide;
  resolvedBy: string | null;
  comments: Array<{
    author: string;
    body: string;
    createdAt: string;
  }>;
}

const REVIEW_THREADS_QUERY = `
query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      id
      reviewThreads(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          originalLine
          diffSide
          resolvedBy { login }
          comments(first: 100) {
            pageInfo { hasNextPage endCursor }
            nodes {
              author { login }
              body
              createdAt
            }
          }
        }
      }
    }
  }
}`;

const THREAD_COMMENTS_PAGE_QUERY = `
query($threadId: ID!, $after: String) {
  node(id: $threadId) {
    ... on PullRequestReviewThread {
      comments(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          author { login }
          body
          createdAt
        }
      }
    }
  }
}`;

export async function fetchPrReviewThreadsGraphQL(
  repo: string,
  prNumber: number,
  token: string,
): Promise<{ pullRequestId: string; threads: RawGraphqlThread[] }> {
  const [owner, name] = repo.split('/');
  if (!owner || !name) {
    throw new Error(`Invalid repo slug "${repo}"`);
  }

  const threads: RawGraphqlThread[] = [];
  let pullRequestId = '';
  let after: string | null = null;
  let pages = 0;

  while (pages < 25) {
    pages += 1;
    const data: {
      repository?: {
        pullRequest?: {
          id?: string;
          reviewThreads?: {
            pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
            nodes?: GraphqlReviewThreadNode[];
          };
        };
      };
    } = await executeGraphql(
      REVIEW_THREADS_QUERY,
      { owner, name, number: prNumber, after },
      token,
      'fetchReviewThreads',
    );

    const prNode = data.repository?.pullRequest;
    if (prNode?.id) {
      pullRequestId = prNode.id;
    }
    const conn = prNode?.reviewThreads;
    const nodes = conn?.nodes ?? [];

    for (const node of nodes) {
      const comments = [...(node.comments?.nodes ?? [])];
      let cHasNext = Boolean(node.comments?.pageInfo?.hasNextPage);
      let cAfter: string | null = node.comments?.pageInfo?.endCursor ?? null;
      let cPages = 0;
      while (cHasNext && cAfter && cPages < 20) {
        cPages += 1;
        const cData: {
          node?: {
            comments?: {
              pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
              nodes?: GraphqlCommentNode[];
            };
          };
        } = await executeGraphql(
          THREAD_COMMENTS_PAGE_QUERY,
          { threadId: node.id, after: cAfter },
          token,
          'fetchThreadComments',
        );
        const cConn = cData.node?.comments;
        comments.push(...(cConn?.nodes ?? []));
        cHasNext = Boolean(cConn?.pageInfo?.hasNextPage);
        cAfter = cConn?.pageInfo?.endCursor ?? null;
      }

      threads.push({
        id: node.id,
        isResolved: Boolean(node.isResolved),
        isOutdated: Boolean(node.isOutdated),
        path: node.path ?? null,
        line: node.line ?? node.originalLine ?? null,
        side: node.diffSide === 'LEFT' ? 'LEFT' : 'RIGHT',
        resolvedBy: node.resolvedBy?.login ?? null,
        comments: comments.map((c) => ({
          author: c.author?.login ?? 'unknown',
          body: c.body ?? '',
          createdAt: c.createdAt ?? '',
        })),
      });
    }

    if (!conn?.pageInfo?.hasNextPage || !conn.pageInfo.endCursor) {
      break;
    }
    after = conn.pageInfo.endCursor;
  }

  return { pullRequestId, threads };
}

function parseThreadSeverityAndFingerprint(
  rootBody: string,
  pathStr: string | null,
): { severity: FindingSeverity; fingerprint: string; blocking: boolean } {
  const markers = extractFindingMarkers(rootBody);
  const firstMarker = markers[0];
  if (firstMarker) {
    const sev = firstMarker.severity ?? 'P1';
    const blocking = firstMarker.blocking ?? (sev === 'P0' || sev === 'P1');
    return {
      severity: sev,
      fingerprint: firstMarker.fingerprint,
      blocking,
    };
  }

  const sevMatch = rootBody.match(/\*\*\[(P[0-3])(?:\s*\/\s*non-blocking)?\]\s*([^*\n]+)\*\*/);
  const severity = (sevMatch?.[1] as FindingSeverity | undefined) ?? 'P1';
  const title = (sevMatch?.[2] ?? rootBody.slice(0, 80)).trim();
  const isNonBlockingTag = /\*\*\[P[0-3]\s*\/\s*non-blocking\]/.test(rootBody);
  return {
    severity,
    fingerprint: computeFindingFingerprint(pathStr, 'unknown', title),
    blocking: !isNonBlockingTag && (severity === 'P0' || severity === 'P1'),
  };
}

export interface PullRequestReviewContext {
  threads: PrReviewThreadSummary[];
  openBlockingThreads: OpenBlockingThreadRef[];
  waivedFingerprints: string[];
  threadlessFindings: ThreadlessFindingRef[];
  recentIssueComments: ReviewThreadCommentSummary[];
  unansweredHumanComments: number;
}

export async function fetchPullRequestReviewContext(params: {
  repo: string;
  prNumber: number;
  projectOwner: string;
  lastReviewedAt?: string;
  botLogin?: string;
  token: string;
}): Promise<PullRequestReviewContext> {
  const isThisReviewBot = (login: string): boolean =>
    isBotAccountLogin(login, params.botLogin ?? 'haechibot[bot]');
  const isNonHuman = (login: string): boolean => isThisReviewBot(login) || isBotLogin(login);

  const [{ threads: rawThreads }, issueComments, reviews] = await Promise.all([
    fetchPrReviewThreadsGraphQL(params.repo, params.prNumber, params.token),
    listIssueCommentsPaginated(params.repo, params.prNumber, params.token),
    listPullReviewsPaginated(params.repo, params.prNumber, params.token),
  ]);

  const humanLogins = new Set<string>();
  for (const t of rawThreads) {
    if (t.resolvedBy && !isNonHuman(t.resolvedBy)) {
      humanLogins.add(t.resolvedBy);
    }
    for (const c of t.comments) {
      if (!isNonHuman(c.author)) {
        humanLogins.add(c.author);
      }
    }
  }
  for (const ic of issueComments) {
    const login = ic.user?.login ?? '';
    if (login && !isNonHuman(login)) {
      humanLogins.add(login);
    }
  }

  const maintainerMap = new Map<string, boolean>();
  await Promise.all(
    [...humanLogins].map(async (login) => {
      maintainerMap.set(
        login,
        await isMaintainerLogin(params.repo, login, params.projectOwner, params.token, {
          throwOnTransient: true,
        }),
      );
    }),
  );

  const classifyRole = (login: string): 'bot' | 'maintainer' | 'author:untrusted' => {
    if (isNonHuman(login)) return 'bot';
    return maintainerMap.get(login) ? 'maintainer' : 'author:untrusted';
  };

  const waivedSet = new Set<string>();
  const threads: PrReviewThreadSummary[] = [];
  const openBlockingThreads: OpenBlockingThreadRef[] = [];
  let unansweredHumanComments = 0;

  for (const raw of rawThreads) {
    const rootComment = raw.comments[0];
    const isOwnReviewThread = Boolean(rootComment && isThisReviewBot(rootComment.author));
    const parsedMeta = parseThreadSeverityAndFingerprint(rootComment?.body ?? '', raw.path);

    let lastBotIdx = -1;
    let lastHumanIdx = -1;
    let maintainerParticipated = Boolean(raw.resolvedBy && maintainerMap.get(raw.resolvedBy));

    const commentsSummary: ReviewThreadCommentSummary[] = raw.comments.map((c, idx) => {
      const role = classifyRole(c.author);
      if (isThisReviewBot(c.author)) lastBotIdx = idx;
      if (role !== 'bot') lastHumanIdx = idx;
      if (role === 'maintainer') maintainerParticipated = true;
      for (const fp of extractWaivedFingerprints(c.body)) {
        if (role === 'maintainer' || isThisReviewBot(c.author)) {
          waivedSet.add(fp);
        }
      }
      return {
        author: c.author,
        role,
        body: c.body.slice(0, MAX_COMMENT_BODY_CHARS),
      };
    });

    const resolvedByMaintainer = Boolean(
      raw.isResolved &&
        raw.resolvedBy &&
        (isThisReviewBot(raw.resolvedBy) || maintainerMap.get(raw.resolvedBy)),
    );
    if (raw.isResolved && resolvedByMaintainer && raw.resolvedBy && !isThisReviewBot(raw.resolvedBy)) {
      // Only treat a human maintainer UI resolve (not bot resolve) as waived;
      // bot resolves from fixes stay closed without suppressing future regressions.
      waivedSet.add(parsedMeta.fingerprint);
    }

    const hasUnansweredHumanReply = isOwnReviewThread && lastHumanIdx > lastBotIdx;
    if (hasUnansweredHumanReply) {
      unansweredHumanComments += 1;
    }

    // Untrusted non-maintainer clicking "Resolve" in UI does NOT clear an open haechibot blocker.
    const effectivelyResolved = raw.isResolved && (!isOwnReviewThread || resolvedByMaintainer);

    const summary: PrReviewThreadSummary = {
      threadId: raw.id,
      isOwnReviewThread,
      isResolved: effectivelyResolved,
      resolvedBy: raw.resolvedBy ?? undefined,
      isOutdated: raw.isOutdated,
      path: raw.path,
      line: raw.line,
      side: raw.side,
      fingerprint: parsedMeta.fingerprint,
      severity: parsedMeta.severity,
      isBlocking: isOwnReviewThread && parsedMeta.blocking,
      maintainerParticipated,
      hasUnansweredHumanReply,
      comments: commentsSummary,
    };
    threads.push(summary);

    if (
      isOwnReviewThread &&
      parsedMeta.blocking &&
      !effectivelyResolved &&
      (parsedMeta.severity === 'P0' || parsedMeta.severity === 'P1')
    ) {
      openBlockingThreads.push({
        threadId: raw.id,
        fingerprint: parsedMeta.fingerprint,
        maintainerParticipated,
      });
    }
  }

  // Also scan recent haechibot review bodies for threadless findings (e.g., 422 folded or path=null) and waived markers.
  const botReviews = reviews.filter(
    (r) => r.state !== 'PENDING' && isThisReviewBot(r.user?.login ?? ''),
  );
  const latestBotReview = botReviews[botReviews.length - 1];
  const threadlessFindings: ThreadlessFindingRef[] = [];
  if (latestBotReview?.body) {
    for (const fp of extractWaivedFingerprints(latestBotReview.body)) {
      waivedSet.add(fp);
    }
    const existingThreadFps = new Set(threads.map((t) => t.fingerprint));
    for (const m of extractFindingMarkers(latestBotReview.body)) {
      if (!existingThreadFps.has(m.fingerprint)) {
        const sev = m.severity ?? 'P1';
        threadlessFindings.push({
          id: m.id,
          fingerprint: m.fingerprint,
          severity: sev,
          blocking: m.blocking ?? (sev === 'P0' || sev === 'P1'),
          summaryLine: `${sev} finding (${m.id}) carried in prior review body`,
        });
      }
    }
  }

  const recentIssueComments: ReviewThreadCommentSummary[] = [];
  const lastBotTime = params.lastReviewedAt ?? latestBotReview?.submitted_at ?? '';
  for (const ic of issueComments.slice(-20)) {
    const login = ic.user?.login ?? 'unknown';
    const role = classifyRole(login);
    const fullBody = ic.body ?? '';
    if (role === 'maintainer' || isThisReviewBot(login)) {
      for (const fp of extractWaivedFingerprints(fullBody)) {
        waivedSet.add(fp);
      }
    }
    const lastBotMs = lastBotTime ? Date.parse(lastBotTime) : Number.NaN;
    const commentMs = ic.created_at ? Date.parse(ic.created_at) : Number.NaN;
    if (role !== 'bot' && Number.isFinite(lastBotMs) && Number.isFinite(commentMs) && commentMs > lastBotMs) {
      unansweredHumanComments += 1;
    }
    recentIssueComments.push({
      author: login,
      role,
      body: fullBody.slice(0, MAX_COMMENT_BODY_CHARS),
    });
  }

  return {
    threads,
    openBlockingThreads,
    waivedFingerprints: [...waivedSet],
    threadlessFindings,
    recentIssueComments: recentIssueComments.slice(-10),
    unansweredHumanComments,
  };
}

export interface CommitStatusInput {
  repo: string;
  sha: string;
  state: 'pending' | 'success' | 'failure' | 'error';
  description: string;
  targetUrl?: string;
  context?: string;
  token: string;
}

export async function setReviewCommitStatus(
  input: CommitStatusInput,
): Promise<{ context: string; state: string; created: boolean }> {
  const context = input.context ?? 'issue-agent/review';
  const want = {
    state: input.state,
    target_url: input.targetUrl ?? null,
    description: input.description.slice(0, 140),
    context,
  };

  try {
    const statuses = await fetchPaginatedJson<{
      context?: string;
      state?: string;
      target_url?: string | null;
      description?: string;
    }>(
      `${GITHUB_API_BASE}/repos/${input.repo}/commits/${input.sha}/statuses?per_page=100`,
      input.token,
      `listStatuses(${input.repo}@${input.sha.slice(0, 8)})`,
    );
    const latest = statuses.find((s) => s.context === context);
    if (
      latest &&
      latest.state === want.state &&
      (latest.target_url ?? null) === want.target_url &&
      (latest.description ?? '') === want.description
    ) {
      return { context, state: want.state, created: false };
    }
  } catch {
    // Proceed to POST status if listing fails transiently.
  }

  const postRes = await fetch(
    `${GITHUB_API_BASE}/repos/${input.repo}/statuses/${input.sha}`,
    {
      method: 'POST',
      headers: {
        ...githubHeaders(input.token),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(want),
    },
  );
  if (!postRes.ok) {
    const text = await postRes.text().catch(() => '');
    throw new Error(
      `GitHub setReviewCommitStatus(${input.repo}@${input.sha.slice(0, 8)}) HTTP ${postRes.status}: ${text.slice(0, 300)}`,
    );
  }
  return { context, state: want.state, created: true };
}

export interface PullRequestInlineCommentInput {
  path: string;
  line: number;
  side?: FindingSide;
  body: string;
}

export interface SubmitPullRequestReviewInput {
  repo: string;
  prNumber: number;
  headSha: string;
  event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';
  body: string;
  comments: PullRequestInlineCommentInput[];
  threadActions?: NormalizedThreadAction[];
  idempotencyKey: string;
  token: string;
  botLogin?: string;
}

export interface SubmitPullRequestReviewResult {
  reviewId: string;
  htmlUrl?: string;
  eventSubmitted: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';
  created: boolean;
  stale: boolean;
  status: string;
}

function formatFoldedCommentsSection(comments: PullRequestInlineCommentInput[]): string {
  if (comments.length === 0) return '';
  const items = comments.map((c) => `- **\`${c.path}:${c.line}\`**\n  ${c.body}`);
  return `\n\n### Findings\n\n${items.join('\n\n')}`;
}

const ADD_PENDING_REVIEW_MUTATION = `
mutation($pullRequestId: ID!, $commitOID: GitObjectID!) {
  addPullRequestReview(input: { pullRequestId: $pullRequestId, commitOID: $commitOID }) {
    pullRequestReview {
      id
      databaseId
      url
    }
  }
}`;

const ADD_DIRECT_REVIEW_MUTATION = `
mutation($pullRequestId: ID!, $commitOID: GitObjectID!, $event: PullRequestReviewEvent!, $body: String!) {
  addPullRequestReview(input: { pullRequestId: $pullRequestId, commitOID: $commitOID, event: $event, body: $body }) {
    pullRequestReview {
      id
      databaseId
      url
    }
  }
}`;

const ADD_REVIEW_THREAD_MUTATION = `
mutation($pullRequestReviewId: ID!, $path: String!, $line: Int!, $side: DiffSide!, $body: String!) {
  addPullRequestReviewThread(input: { pullRequestReviewId: $pullRequestReviewId, path: $path, line: $line, side: $side, body: $body }) {
    thread {
      id
    }
  }
}`;

const SUBMIT_REVIEW_MUTATION = `
mutation($pullRequestReviewId: ID!, $event: PullRequestReviewEvent!, $body: String!) {
  submitPullRequestReview(input: { pullRequestReviewId: $pullRequestReviewId, event: $event, body: $body }) {
    pullRequestReview {
      id
      databaseId
      url
      state
    }
  }
}`;

const ADD_THREAD_REPLY_MUTATION = `
mutation($threadId: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) {
    comment {
      id
      databaseId
    }
  }
}`;

const RESOLVE_THREAD_MUTATION = `
mutation($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) {
    thread {
      id
      isResolved
    }
  }
}`;

async function reconcileThreadActions(params: {
  repo: string;
  prNumber: number;
  threadActions: NormalizedThreadAction[];
  idempotencyKey: string;
  token: string;
  botLogin?: string;
}): Promise<void> {
  if (params.threadActions.length === 0) {
    return;
  }

  const { threads } = await fetchPrReviewThreadsGraphQL(params.repo, params.prNumber, params.token);
  const byId = new Map(threads.map((t) => [t.id, t]));

  for (const act of params.threadActions) {
    const existing = byId.get(act.threadId);
    if (!existing) {
      continue;
    }
    const rootAuthor = existing.comments[0]?.author;
    if (!rootAuthor || !isBotAccountLogin(rootAuthor, params.botLogin ?? 'haechibot[bot]')) {
      continue;
    }

    const replyMarker = `<!-- agent-platform:reply:${params.idempotencyKey}:${act.threadId} -->`;
    const alreadyReplied = existing.comments.some((c) => c.body.includes(replyMarker));

    const trimmedReply = act.replyBody.trim();
    const shouldReply =
      !alreadyReplied &&
      (trimmedReply.length > 0 || (act.action === 'waive' && Boolean(act.fingerprint)));

    if (shouldReply) {
      const parts: string[] = [];
      if (trimmedReply) parts.push(trimmedReply);
      if (act.action === 'waive' && act.fingerprint) {
        parts.push(formatWaivedMarker(act.fingerprint));
      }
      parts.push(replyMarker);
      await executeGraphql(
        ADD_THREAD_REPLY_MUTATION,
        { threadId: act.threadId, body: parts.join('\n\n') },
        params.token,
        'addThreadReply',
      );
    }

    if (act.resolve && !existing.isResolved) {
      await executeGraphql(
        RESOLVE_THREAD_MUTATION,
        { threadId: act.threadId },
        params.token,
        'resolveReviewThread',
      );
    }
  }
}

export async function submitPullRequestReview(
  input: SubmitPullRequestReviewInput,
): Promise<SubmitPullRequestReviewResult> {
  const botLogin = (input.botLogin ?? 'haechibot[bot]').toLowerCase();
  const marker = `<!-- agent-platform:review:${input.idempotencyKey} -->`;

  const pr = await getPullRequestMetadata(input.repo, input.prNumber, input.token);
  if (pr.state !== 'open') {
    return {
      reviewId: 'skipped-closed',
      eventSubmitted: 'COMMENT',
      created: false,
      stale: false,
      status: 'skipped:closed',
    };
  }

  if (pr.headSha !== input.headSha) {
    return {
      reviewId: 'skipped-stale',
      eventSubmitted: 'COMMENT',
      created: false,
      stale: true,
      status: 'skipped:stale',
    };
  }

  const existingReviews = await listPullReviewsPaginated(input.repo, input.prNumber, input.token);
  const existing = existingReviews.find(
    (r) =>
      r.state !== 'PENDING' &&
      (r.user?.login ?? '').toLowerCase() === botLogin &&
      (r.body ?? '').includes(marker),
  );
  if (existing) {
    const mappedState =
      existing.state === 'APPROVED'
        ? 'APPROVE'
        : existing.state === 'CHANGES_REQUESTED'
          ? 'REQUEST_CHANGES'
          : 'COMMENT';

    await reconcileThreadActions({
      repo: input.repo,
      prNumber: input.prNumber,
      threadActions: input.threadActions ?? [],
      idempotencyKey: input.idempotencyKey,
      token: input.token,
      botLogin,
    });

    return {
      reviewId: String(existing.id),
      htmlUrl: existing.html_url,
      eventSubmitted: mappedState,
      created: false,
      stale: false,
      status: `reused:${mappedState}`,
    };
  }

  // Remove any orphaned PENDING review belonging to this bot so addPullRequestReview never conflicts.
  for (const r of existingReviews) {
    if (r.state === 'PENDING' && (r.user?.login ?? '').toLowerCase() === botLogin) {
      await fetch(`${GITHUB_API_BASE}/repos/${input.repo}/pulls/${input.prNumber}/reviews/${r.id}`, {
        method: 'DELETE',
        headers: githubHeaders(input.token),
      }).catch(() => undefined);
    }
  }

  let event = input.event;
  let body = input.body.trim();
  if (event !== 'COMMENT' && pr.authorLogin.toLowerCase() === botLogin) {
    const verb = event === 'APPROVE' ? 'approve' : 'request changes on';
    body = `**Verdict: ${event}** — GitHub does not let the app ${verb} its own pull request, so this verdict is submitted as a comment review.\n\n${body}`;
    event = 'COMMENT';
  }

  if (!pr.nodeId) {
    throw new Error(`GitHub getPullRequest(${input.repo}#${input.prNumber}) missing node_id`);
  }

  let createdDatabaseId: string;
  let createdUrl: string | undefined;

  if (input.comments.length === 0) {
    const finalBody = `${body}\n\n${marker}`;
    const directRes = await executeGraphql<{
      addPullRequestReview?: {
        pullRequestReview?: { id: string; databaseId?: number | null; url?: string };
      };
    }>(
      ADD_DIRECT_REVIEW_MUTATION,
      { pullRequestId: pr.nodeId, commitOID: input.headSha, event, body: finalBody },
      input.token,
      'addDirectPullRequestReview',
    );
    const rev = directRes.addPullRequestReview?.pullRequestReview;
    createdDatabaseId = String(rev?.databaseId ?? rev?.id ?? 'unknown');
    createdUrl = rev?.url;
  } else {
    const pendingRes = await executeGraphql<{
      addPullRequestReview?: {
        pullRequestReview?: { id: string; databaseId?: number | null; url?: string };
      };
    }>(
      ADD_PENDING_REVIEW_MUTATION,
      { pullRequestId: pr.nodeId, commitOID: input.headSha },
      input.token,
      'addPendingPullRequestReview',
    );
    const pendingReviewId = pendingRes.addPullRequestReview?.pullRequestReview?.id;
    if (!pendingReviewId) {
      throw new Error(`Failed to open pending pull request review on ${input.repo}#${input.prNumber}`);
    }

    const foldedComments: PullRequestInlineCommentInput[] = [];
    const INLINE_ANCHOR_ERROR_RE =
      /422|unprocessable|could not be resolved|diff|line|path|side|start_line|not part of|invalid/i;
    for (const c of input.comments) {
      try {
        await executeGraphql(
          ADD_REVIEW_THREAD_MUTATION,
          {
            pullRequestReviewId: pendingReviewId,
            path: c.path,
            line: c.line,
            side: c.side ?? 'RIGHT',
            body: c.body,
          },
          input.token,
          'addPullRequestReviewThread',
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!INLINE_ANCHOR_ERROR_RE.test(msg)) {
          throw err;
        }
        // Per-comment 422/out-of-diff fallback: fold only the failing anchor into review body.
        foldedComments.push(c);
      }
    }

    const finalBody = `${body}${formatFoldedCommentsSection(foldedComments)}\n\n${marker}`;
    const submitRes = await executeGraphql<{
      submitPullRequestReview?: {
        pullRequestReview?: { id: string; databaseId?: number | null; url?: string; state?: string };
      };
    }>(
      SUBMIT_REVIEW_MUTATION,
      { pullRequestReviewId: pendingReviewId, event, body: finalBody },
      input.token,
      'submitPullRequestReview',
    );
    const submitted = submitRes.submitPullRequestReview?.pullRequestReview;
    createdDatabaseId = String(submitted?.databaseId ?? submitted?.id ?? pendingReviewId);
    createdUrl = submitted?.url;
  }

  await reconcileThreadActions({
    repo: input.repo,
    prNumber: input.prNumber,
    threadActions: input.threadActions ?? [],
    idempotencyKey: input.idempotencyKey,
    token: input.token,
    botLogin,
  });

  return {
    reviewId: createdDatabaseId,
    htmlUrl: createdUrl,
    eventSubmitted: event,
    created: true,
    stale: false,
    status: `published:${event}`,
  };
}

async function hasCommitObject(gitDir: string, sha: string, signal?: AbortSignal): Promise<boolean> {
  const res = await runHardenedGit({
    args: ['--git-dir', gitDir, 'cat-file', '-e', `${sha}^{commit}`],
    signal,
  });
  return res.code === 0;
}

async function isAncestorCommit(
  gitDir: string,
  ancestorSha: string,
  descendantSha: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const res = await runHardenedGit({
    args: ['--git-dir', gitDir, 'merge-base', '--is-ancestor', ancestorSha, descendantSha],
    signal,
  });
  return res.code === 0;
}

async function computePatchId(
  gitDir: string,
  sha: string,
  token: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const showRes = await runHardenedGit({
    args: ['--git-dir', gitDir, 'show', '--format=', sha],
    token,
    signal,
  });
  if (showRes.code !== 0 || !showRes.stdout.trim()) return null;

  const patchRes = await runHardenedGit({
    args: ['patch-id', '--stable'],
    stdinText: showRes.stdout,
    signal,
  });
  if (patchRes.code !== 0) return null;
  const patchId = patchRes.stdout.trim().split(/\s+/)[0];
  return patchId || null;
}

/**
 * Parses `git diff --unified=0` output into exact changed RIGHT and LEFT line ranges per file.
 */
export function parseUnifiedZeroDiffRanges(diffOutput: string): {
  changedFiles: string[];
  rightLinesByFile: Record<string, LineRange[]>;
  leftLinesByFile: Record<string, LineRange[]>;
} {
  const changedFilesSet = new Set<string>();
  const rightLinesByFile: Record<string, LineRange[]> = {};
  const leftLinesByFile: Record<string, LineRange[]> = {};
  let currentFile: string | null = null;
  let oldFile: string | null = null;

  for (const line of diffOutput.split('\n')) {
    if (line.startsWith('--- a/')) {
      oldFile = line.slice(6).trim();
    } else if (line.startsWith('--- /dev/null')) {
      oldFile = null;
    } else if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6).trim();
      changedFilesSet.add(currentFile);
    } else if (line.startsWith('+++ /dev/null') && oldFile) {
      currentFile = oldFile;
      changedFilesSet.add(currentFile);
    } else if (line.startsWith('@@ ') && currentFile) {
      const m = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      if (!m) continue;
      const oldStart = Number.parseInt(m[1]!, 10);
      const oldCount = m[2] !== undefined ? Number.parseInt(m[2], 10) : 1;
      const newStart = Number.parseInt(m[3]!, 10);
      const newCount = m[4] !== undefined ? Number.parseInt(m[4], 10) : 1;

      if (oldCount > 0) {
        (leftLinesByFile[currentFile] ??= []).push({
          start: oldStart,
          end: oldStart + oldCount - 1,
        });
      }
      if (newCount > 0) {
        (rightLinesByFile[currentFile] ??= []).push({
          start: newStart,
          end: newStart + newCount - 1,
        });
      } else if (oldCount > 0) {
        // Pure deletion also maps an anchor point on RIGHT for adjacent review lines.
        const anchor = Math.max(1, newStart);
        (rightLinesByFile[currentFile] ??= []).push({ start: anchor, end: anchor });
      }
    }
  }

  return {
    changedFiles: [...changedFilesSet],
    rightLinesByFile,
    leftLinesByFile,
  };
}

export interface InspectedPrMirror {
  patchIds: string[];
  patchIdsComplete: boolean;
  changedFiles: string[];
  additions: number;
  deletions: number;
  diffText: string;
  incrementalChangedFiles: string[];
  incrementalAdditions: number;
  incrementalDeletions: number;
  incrementalDiffText: string;
  incrementalScope: IncrementalDiffScope;
}

async function computeDiffStats(
  gitDir: string,
  fromRef: string,
  toRef: string,
  token: string,
  signal?: AbortSignal,
): Promise<{
  changedFiles: string[];
  additions: number;
  deletions: number;
  diffText: string;
}> {
  const namesRes = await runHardenedGit({
    args: ['--git-dir', gitDir, 'diff', '--name-only', `${fromRef}..${toRef}`],
    token,
    signal,
  });
  const changedFiles = (namesRes.code === 0 ? namesRes.stdout : '')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);

  const numstatRes = await runHardenedGit({
    args: ['--git-dir', gitDir, 'diff', '--numstat', `${fromRef}..${toRef}`],
    token,
    signal,
  });
  let additions = 0;
  let deletions = 0;
  for (const line of (numstatRes.code === 0 ? numstatRes.stdout : '').split('\n')) {
    if (!line) continue;
    const [addStr, delStr, ...fileParts] = line.split('\t');
    const filePath = fileParts.join('\t');
    if (!filePath || isDocOrLockfilePath(filePath)) continue;
    const addNum = Number.parseInt(addStr ?? '0', 10);
    const delNum = Number.parseInt(delStr ?? '0', 10);
    if (Number.isFinite(addNum)) additions += addNum;
    if (Number.isFinite(delNum)) deletions += delNum;
  }

  const codeFiles = changedFiles.filter((f) => !isDocOrLockfilePath(f));
  let unifiedZeroDiff = '';
  if (codeFiles.length > 0) {
    const rawDiffRes = await runHardenedGit({
      args: [
        '--git-dir',
        gitDir,
        'diff',
        '--unified=0',
        `${fromRef}..${toRef}`,
        '--',
        ...codeFiles.slice(0, 100),
      ],
      token,
      signal,
    }).catch(() => ({ code: 1, stdout: '', stderr: '' }));
    if (rawDiffRes.code === 0) {
      unifiedZeroDiff = rawDiffRes.stdout;
    }
  }

  return {
    changedFiles,
    additions,
    deletions,
    diffText: unifiedZeroDiff.slice(0, MAX_DIFF_SCAN_BYTES),
  };
}

async function fetchPrCommitsIntoGitDir(options: {
  gitDir: string;
  repo: string;
  token: string;
  prNumber?: number;
  baseRef?: string;
  baseSha?: string;
  headSha: string;
  lastReviewedSha?: string;
  blobless?: boolean;
  signal?: AbortSignal;
}): Promise<void> {
  const remoteUrl = `https://github.com/${options.repo}.git`;
  await runHardenedGit({
    args: ['--git-dir', options.gitDir, 'remote', 'add', 'origin', remoteUrl],
    signal: options.signal,
  });

  // Preflight has a four-minute activity deadline. A full checkout has
  // fifteen minutes, including the first fetch before a cache exists.
  const fetchTimeout = options.blobless ? 180_000 : 600_000;
  const filterArgs = options.blobless ? ['--filter=blob:none'] : [];
  const refspecs: string[] = [];
  if (options.baseRef) {
    refspecs.push(`+refs/heads/${options.baseRef}:refs/remotes/origin/${options.baseRef}`);
  }
  if (options.prNumber !== undefined) {
    refspecs.push(`+refs/pull/${options.prNumber}/head:refs/remotes/origin/pr-${options.prNumber}`);
  }

  if (refspecs.length > 0) {
    const res = await runHardenedGit({
      args: ['--git-dir', options.gitDir, 'fetch', '-q', '--no-tags', ...filterArgs, 'origin', ...refspecs],
      token: options.token,
      timeoutMs: fetchTimeout,
      signal: options.signal,
    });
    if (res.code !== 0) {
      const shas = [options.baseSha, options.headSha].filter((s): s is string => Boolean(s));
      if (shas.length > 0) {
        const fallback = await runHardenedGit({
          args: ['--git-dir', options.gitDir, 'fetch', '-q', '--no-tags', ...filterArgs, 'origin', ...shas],
          token: options.token,
          timeoutMs: fetchTimeout,
          signal: options.signal,
        });
        if (fallback.code !== 0) {
          throw new Error(`git fetch ${options.repo} failed: ${fallback.stderr || res.stderr}`);
        }
      } else {
        throw new Error(`git fetch ${options.repo} failed: ${res.stderr}`);
      }
    }
  } else {
    const shas = [options.baseSha, options.headSha].filter((s): s is string => Boolean(s));
    if (shas.length > 0) {
      const res = await runHardenedGit({
        args: ['--git-dir', options.gitDir, 'fetch', '-q', '--no-tags', ...filterArgs, 'origin', ...shas],
        token: options.token,
        timeoutMs: fetchTimeout,
        signal: options.signal,
      });
      if (res.code !== 0) {
        throw new Error(`git fetch ${options.repo} failed: ${res.stderr}`);
      }
    }
  }

  if (options.baseSha && !(await hasCommitObject(options.gitDir, options.baseSha, options.signal))) {
    const r = await runHardenedGit({
      args: ['--git-dir', options.gitDir, 'fetch', '-q', '--no-tags', ...filterArgs, 'origin', options.baseSha],
      token: options.token,
      signal: options.signal,
    });
    if (r.code !== 0) throw new Error(`git fetch baseSha failed: ${r.stderr}`);
  }
  if (!(await hasCommitObject(options.gitDir, options.headSha, options.signal))) {
    const r = await runHardenedGit({
      args: ['--git-dir', options.gitDir, 'fetch', '-q', '--no-tags', ...filterArgs, 'origin', options.headSha],
      token: options.token,
      signal: options.signal,
    });
    if (r.code !== 0) throw new Error(`git fetch headSha failed: ${r.stderr}`);
  }
  if (
    options.lastReviewedSha &&
    !(await hasCommitObject(options.gitDir, options.lastReviewedSha, options.signal))
  ) {
    await runHardenedGit({
      args: ['--git-dir', options.gitDir, 'fetch', '-q', '--no-tags', ...filterArgs, 'origin', options.lastReviewedSha],
      token: options.token,
      signal: options.signal,
    }).catch(() => undefined);
  }
}

/**
 * Inspects PR merge-base, patch-ids, diff metrics, and incremental ranges inside an isolated
 * ephemeral bare directory. Only verified Git object packs can be reused.
 */
export async function ensureRepoMirrorAndInspect(options: {
  repo: string;
  prNumber: number;
  baseSha: string;
  headSha: string;
  baseRef: string;
  lastReviewedSha?: string;
  token: string;
  workspaceBaseDir?: string;
  signal?: AbortSignal;
}): Promise<InspectedPrMirror> {
  const baseDir = options.workspaceBaseDir ?? process.env.AGENT_WORKSPACE_DIR ?? os.tmpdir();
  await fs.mkdir(baseDir, { recursive: true });
  const gitDir = await fs.mkdtemp(path.join(baseDir, 'pr-preflight-'));

  try {
    const initRes = await runHardenedGit({
      args: ['init', '--bare', '-q', gitDir],
      signal: options.signal,
    });
    if (initRes.code !== 0) {
      throw new Error(`git init --bare failed: ${initRes.stderr}`);
    }

    const cache = reviewCache(options.repo, options.baseSha, options.headSha);
    if (cache) await restoreReviewPack(cache, gitDir, options.signal);
    await fetchPrCommitsIntoGitDir({
      gitDir,
      repo: options.repo,
      token: options.token,
      prNumber: options.prNumber,
      baseRef: options.baseRef,
      baseSha: options.baseSha,
      headSha: options.headSha,
      lastReviewedSha: options.lastReviewedSha,
      blobless: true,
      signal: options.signal,
    });

    let mergeBase = options.baseSha;
    const mbRes = await runHardenedGit({
      args: ['--git-dir', gitDir, 'merge-base', options.baseSha, options.headSha],
      signal: options.signal,
    }).catch(() => ({ code: 1, stdout: '', stderr: '' }));
    if (mbRes.code === 0 && mbRes.stdout.trim()) {
      mergeBase = mbRes.stdout.trim();
    }

    const patchIds: string[] = [];
    let patchIdsComplete = false;
    try {
      const revsRes = await runHardenedGit({
        args: [
          '--git-dir',
          gitDir,
          'rev-list',
          '--max-count',
          String(MAX_PATCH_ID_COMMITS + 1),
          `${mergeBase}..${options.headSha}`,
        ],
        signal: options.signal,
      });
      if (revsRes.code !== 0) {
        throw new Error(revsRes.stderr);
      }
      const commits = revsRes.stdout
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      if (commits.length <= MAX_PATCH_ID_COMMITS) {
        let allResolved = true;
        for (const sha of commits) {
          const pid = await computePatchId(gitDir, sha, options.token, options.signal);
          if (pid) {
            patchIds.push(pid);
          } else {
            const diffStatRes = await runHardenedGit({
              args: ['--git-dir', gitDir, 'show', '--format=', sha],
              token: options.token,
              signal: options.signal,
            });
            if (diffStatRes.stdout.trim()) {
              allResolved = false;
            }
          }
        }
        patchIdsComplete = allResolved;
      }
    } catch {
      patchIdsComplete = false;
    }

    const fullStats = await computeDiffStats(gitDir, mergeBase, options.headSha, options.token, options.signal);

    let incrementalChangedFiles = fullStats.changedFiles;
    let incrementalAdditions = fullStats.additions;
    let incrementalDeletions = fullStats.deletions;
    let incrementalDiffText = fullStats.diffText;
    let incrementalScope: IncrementalDiffScope = {
      available: false,
      changedFiles: [],
      rightLinesByFile: {},
      leftLinesByFile: {},
    };

    if (options.lastReviewedSha && (await hasCommitObject(gitDir, options.lastReviewedSha, options.signal))) {
      const isAncestor = await isAncestorCommit(gitDir, options.lastReviewedSha, options.headSha, options.signal);
      if (isAncestor) {
        let prevMergeBase = options.baseSha;
        const prevMbRes = await runHardenedGit({
          args: ['--git-dir', gitDir, 'merge-base', options.baseSha, options.lastReviewedSha],
          signal: options.signal,
        }).catch(() => ({ code: 1, stdout: '', stderr: '' }));
        if (prevMbRes.code === 0 && prevMbRes.stdout.trim()) {
          prevMergeBase = prevMbRes.stdout.trim();
        }

        if (prevMergeBase === mergeBase) {
          const incStats = await computeDiffStats(
            gitDir,
            options.lastReviewedSha,
            options.headSha,
            options.token,
            options.signal,
          );
          try {
            const parsedAllDiff = await runHardenedGit({
              args: [
                '--git-dir',
                gitDir,
                'diff',
                '--unified=0',
                `${options.lastReviewedSha}..${options.headSha}`,
              ],
              token: options.token,
              signal: options.signal,
            });
            if (parsedAllDiff.code !== 0) {
              throw new Error(parsedAllDiff.stderr);
            }
            const ranges = parseUnifiedZeroDiffRanges(parsedAllDiff.stdout);

            incrementalChangedFiles = incStats.changedFiles;
            incrementalAdditions = incStats.additions;
            incrementalDeletions = incStats.deletions;
            incrementalDiffText = incStats.diffText;
            incrementalScope = {
              available: true,
              changedFiles: incStats.changedFiles,
              rightLinesByFile: ranges.rightLinesByFile,
              leftLinesByFile: ranges.leftLinesByFile,
            };
          } catch (err) {
            console.warn(
              `[pr-git-stats] skipping incrementalScope for ${options.repo}#${options.prNumber}: ${(err as Error).message}`,
            );
            incrementalScope = {
              available: false,
              changedFiles: [],
              rightLinesByFile: {},
              leftLinesByFile: {},
            };
          }
        }
      }
    }

    return {
      patchIds,
      patchIdsComplete,
      changedFiles: fullStats.changedFiles,
      additions: fullStats.additions,
      deletions: fullStats.deletions,
      diffText: fullStats.diffText,
      incrementalChangedFiles,
      incrementalAdditions,
      incrementalDeletions,
      incrementalDiffText,
      incrementalScope,
    };
  } finally {
    await fs.rm(gitDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface AcquiredWorktreeSlot {
  repoRoot: string;
  codegraphSynced: boolean;
  release(): Promise<void>;
}

async function syncCodegraphInSlot(slotDir: string, signal?: AbortSignal): Promise<boolean> {
  const cgEnv: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: process.env.HOME ?? '/tmp',
    TMPDIR: process.env.TMPDIR ?? '/tmp',
    LANG: 'C.UTF-8',
    CODEGRAPH_NO_DOWNLOAD: '1',
  };
  try {
    await execFileAsync('codegraph', ['unlock', slotDir], { env: cgEnv, signal }).catch(() => undefined);
    await execFileAsync('codegraph', ['init', '--yes', '--local-only', slotDir], {
      env: cgEnv,
      timeout: 120_000,
      signal,
    });
    return true;
  } catch (err) {
    console.warn(`[pr-review-workspace] codegraph prep skipped for ${slotDir}: ${(err as Error).message}`);
    return false;
  }
}

/**
 * Checks out the PR head into a completely isolated ephemeral directory (`pr-review-*`)
 * via hardened git and removes the entire directory in `release()`. Zero shared writable
 * mirrors or worktrees persist across PR reviews.
 */
export async function acquirePrWorktreeSlot(options: {
  repo: string;
  headSha: string;
  prNumber?: number;
  baseRef?: string;
  baseSha?: string;
  token?: string;
  workspaceBaseDir?: string;
  enableCodeGraph?: boolean;
  signal?: AbortSignal;
}): Promise<AcquiredWorktreeSlot> {
  const baseDir = options.workspaceBaseDir ?? process.env.AGENT_WORKSPACE_DIR ?? os.tmpdir();
  await fs.mkdir(baseDir, { recursive: true });
  const reviewRoot = await fs.mkdtemp(path.join(baseDir, 'pr-review-'));
  const repoRoot = path.join(reviewRoot, 'repo');

  const release = async (): Promise<void> => {
    await fs.rm(reviewRoot, { recursive: true, force: true }).catch(() => undefined);
  };

  try {
    await fs.mkdir(repoRoot, { recursive: true });
    const initRes = await runHardenedGit({
      args: ['init', '-q', repoRoot],
      signal: options.signal,
    });
    if (initRes.code !== 0) {
      throw new Error(`git init failed: ${initRes.stderr}`);
    }

    if (!options.token) {
      throw new Error('GitHub read token is required to fetch ephemeral PR checkout');
    }

    const gitDir = path.join(repoRoot, '.git');
    const cache = reviewCache(options.repo, options.baseSha, options.headSha);
    const token = options.token;
    const prepare = async () => {
      const restored = cache && await restoreReviewPack(cache, gitDir, options.signal);
      // Review tools must be able to read arbitrary history offline.
      await fetchPrCommitsIntoGitDir({ ...options, gitDir, token, blobless: false });
      if (cache && restored !== cache.file) await saveReviewPack(cache, gitDir, options.signal);
    };
    if (cache) await withRepoLock(`review:${cache.key}`, prepare);
    else await prepare();

    const checkoutRes = await runHardenedGit({
      args: ['-C', repoRoot, 'checkout', '-q', '--force', '--detach', options.headSha],
      signal: options.signal,
    });
    if (checkoutRes.code !== 0) {
      throw new Error(`git checkout failed: ${checkoutRes.stderr}`);
    }

    const codegraphSynced = options.enableCodeGraph
      ? await syncCodegraphInSlot(repoRoot, options.signal)
      : false;

    return {
      repoRoot,
      codegraphSynced,
      release,
    };
  } catch (err) {
    await release();
    throw err;
  }
}
