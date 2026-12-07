import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { isLockfilePath } from '../context-pack/review-tier.js';

const execFileAsync = promisify(execFile);

const GITHUB_API_BASE = 'https://api.github.com';
const MAX_DIFF_SCAN_BYTES = 512 * 1024;
const MAX_PATCH_ID_COMMITS = 30;

export async function readTokenFromFile(
  tokenFile = process.env.GITHUB_TOKEN_FILE ?? '/run/agent-platform/github/token',
): Promise<string> {
  if (process.env.GITHUB_TOKEN && process.env.GITHUB_TOKEN.trim().length > 0) {
    return process.env.GITHUB_TOKEN.trim();
  }
  const raw = await fs.readFile(tokenFile, 'utf8');
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`GitHub token file "${tokenFile}" is empty`);
  }
  return trimmed;
}

function githubHeaders(token: string, accept = 'application/vnd.github+json'): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: accept,
    'User-Agent': 'homelab-agent-platform/1.0',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

export interface PullRequestSummary {
  number: number;
  title: string;
  state: string;
  draft: boolean;
  authorLogin: string;
  isBotAuthor: boolean;
  isDependabot: boolean;
  baseSha: string;
  headSha: string;
  baseRef: string;
  headRef: string;
  updatedAt: string;
  htmlUrl: string;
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
    number: number;
    title: string;
    state: string;
    draft: boolean;
    updated_at: string;
    html_url: string;
    user: { login: string; type?: string };
    base: { sha: string; ref: string };
    head: { sha: string; ref: string };
  };

  const authorLogin = pr.user?.login ?? 'unknown';
  return {
    number: pr.number,
    title: pr.title,
    state: pr.state,
    draft: Boolean(pr.draft),
    authorLogin,
    isBotAuthor: pr.user?.type === 'Bot' || isBotLogin(authorLogin),
    isDependabot: authorLogin.toLowerCase().includes('dependabot'),
    baseSha: pr.base.sha,
    headSha: pr.head.sha,
    baseRef: pr.base.ref,
    headRef: pr.head.ref,
    updatedAt: pr.updated_at,
    htmlUrl: pr.html_url,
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

  const listRes = await fetch(
    `${GITHUB_API_BASE}/repos/${input.repo}/commits/${input.sha}/statuses?per_page=100`,
    { headers: githubHeaders(input.token) },
  );
  if (listRes.ok) {
    const statuses = (await listRes.json()) as Array<{
      context?: string;
      state?: string;
      target_url?: string | null;
      description?: string;
    }>;
    const latest = statuses.find((s) => s.context === context);
    if (
      latest &&
      latest.state === want.state &&
      (latest.target_url ?? null) === want.target_url &&
      (latest.description ?? '') === want.description
    ) {
      return { context, state: want.state, created: false };
    }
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
  body: string;
}

export interface SubmitPullRequestReviewInput {
  repo: string;
  prNumber: number;
  headSha: string;
  event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';
  body: string;
  comments: PullRequestInlineCommentInput[];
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

  const stale = pr.headSha !== input.headSha;
  const reviewsRes = await fetch(
    `${GITHUB_API_BASE}/repos/${input.repo}/pulls/${input.prNumber}/reviews?per_page=100`,
    { headers: githubHeaders(input.token) },
  );
  if (!reviewsRes.ok) {
    throw new Error(`GitHub listPullReviews(${input.repo}#${input.prNumber}) HTTP ${reviewsRes.status}`);
  }
  const existingReviews = (await reviewsRes.json()) as Array<{
    id: number;
    state?: string;
    html_url?: string;
    body?: string;
    user?: { login?: string };
  }>;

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
    return {
      reviewId: String(existing.id),
      htmlUrl: existing.html_url,
      eventSubmitted: mappedState,
      created: false,
      stale,
      status: `reused:${mappedState}`,
    };
  }

  let event = input.event;
  let body = input.body.trim();
  if (event !== 'COMMENT' && pr.authorLogin.toLowerCase() === botLogin) {
    const verb = event === 'APPROVE' ? 'approve' : 'request changes on';
    body = `**Verdict: ${event}** — GitHub does not let the app ${verb} its own pull request, so this verdict is submitted as a comment review.\n\n${body}`;
    event = 'COMMENT';
  }
  if (stale) {
    body = `**Stale review** — this covers \`${input.headSha.slice(0, 12)}\`, but the pull request head has since moved to \`${pr.headSha.slice(0, 12)}\`.\n\n${body}`;
  }

  const withMarker = `${body}\n\n${marker}`;
  const postReview = async (
    reviewBody: string,
    inlineComments: PullRequestInlineCommentInput[],
  ): Promise<Response> =>
    fetch(`${GITHUB_API_BASE}/repos/${input.repo}/pulls/${input.prNumber}/reviews`, {
      method: 'POST',
      headers: {
        ...githubHeaders(input.token),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        commit_id: input.headSha,
        event,
        body: reviewBody,
        comments: inlineComments.map((c) => ({
          path: c.path,
          line: c.line,
          side: 'RIGHT',
          body: c.body,
        })),
      }),
    });

  let res = await postReview(withMarker, input.comments);
  if (res.status === 422 && input.comments.length > 0) {
    // Line/path outside diff hunk (or commit rewritten); fold findings into review body cleanly.
    const foldedBody = `${body}${formatFoldedCommentsSection(input.comments)}\n\n${marker}`;
    res = await postReview(foldedBody, []);
  }
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(
      `GitHub submitPullRequestReview(${input.repo}#${input.prNumber}) HTTP ${res.status}: ${errText.slice(0, 400)}`,
    );
  }

  const created = (await res.json()) as { id: number; html_url?: string };
  return {
    reviewId: String(created.id),
    htmlUrl: created.html_url,
    eventSubmitted: event,
    created: true,
    stale,
    status: `published:${event}`,
  };
}

const repoMutexes = new Map<string, Promise<void>>();
const activeWorktreeSlots = new Map<string, Set<number>>();

function sanitizeRepoSlug(repo: string): string {
  return repo.replace(/[^A-Za-z0-9_.-]+/g, '__');
}

function mirrorPathForRepo(workspaceBaseDir: string, repo: string): string {
  return path.join(workspaceBaseDir, 'mirrors', `${sanitizeRepoSlug(repo)}.git`);
}

function worktreeSlotPath(workspaceBaseDir: string, repo: string, slotIdx: number): string {
  return path.join(workspaceBaseDir, 'worktrees', sanitizeRepoSlug(repo), `slot-${slotIdx}`);
}

async function withRepoLock<T>(repo: string, fn: () => Promise<T>): Promise<T> {
  const prev = repoMutexes.get(repo) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => gate, () => gate);
  repoMutexes.set(repo, tail);

  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (repoMutexes.get(repo) === tail) {
      repoMutexes.delete(repo);
    }
  }
}

async function withGitAskpass<T>(
  workspaceBaseDir: string,
  token: string,
  fn: (gitEnv: NodeJS.ProcessEnv) => Promise<T>,
): Promise<T> {
  await fs.mkdir(workspaceBaseDir, { recursive: true });
  const askpassPath = path.join(workspaceBaseDir, `.askpass-${crypto.randomUUID().slice(0, 8)}.sh`);
  await fs.writeFile(
    askpassPath,
    '#!/bin/sh\ncase "$1" in\n*Username*) printf "x-access-token\\n" ;;\n*) printf "%s\\n" "$GH_ASKPASS_TOKEN" ;;\nesac\n',
    { mode: 0o700 },
  );
  const gitEnv: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: askpassPath,
    GH_ASKPASS_TOKEN: token,
  };
  try {
    return await fn(gitEnv);
  } finally {
    await fs.rm(askpassPath, { force: true }).catch(() => undefined);
  }
}

async function hasCommitObject(gitDir: string, sha: string): Promise<boolean> {
  try {
    await execFileAsync('git', ['--git-dir', gitDir, 'cat-file', '-e', `${sha}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

async function computePatchId(gitDir: string, sha: string): Promise<string | null> {
  const { stdout: diffOut } = await execFileAsync(
    'git',
    ['--git-dir', gitDir, 'show', '--format=', sha],
    { maxBuffer: 4 * 1024 * 1024 },
  );
  if (!diffOut.trim()) return null;

  return new Promise((resolve) => {
    const child = spawn('git', ['patch-id', '--stable'], {
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    child.on('error', () => resolve(null));
    child.on('close', (code) => {
      if (code !== 0) {
        resolve(null);
        return;
      }
      const patchId = out.trim().split(/\s+/)[0];
      resolve(patchId || null);
    });
    child.stdin.write(diffOut);
    child.stdin.end();
  });
}

export interface InspectedPrMirror {
  mirrorDir: string;
  mergeBase: string;
  patchIds: string[];
  changedFiles: string[];
  additions: number;
  deletions: number;
  diffText: string;
}

/**
 * Maintains an incremental bare mirror per repository and computes merge-base,
 * patch-ids, changed files, and non-lockfile diff metrics without creating a throwaway clone.
 */
export async function ensureRepoMirrorAndInspect(options: {
  repo: string;
  prNumber: number;
  baseSha: string;
  headSha: string;
  baseRef: string;
  token: string;
  workspaceBaseDir?: string;
}): Promise<InspectedPrMirror> {
  const baseDir = options.workspaceBaseDir ?? process.env.AGENT_WORKSPACE_DIR ?? os.tmpdir();
  const mirrorDir = mirrorPathForRepo(baseDir, options.repo);

  return withRepoLock(options.repo, async () => {
    await withGitAskpass(baseDir, options.token, async (gitEnv) => {
      const headFile = path.join(mirrorDir, 'HEAD');
      let initialized = false;
      try {
        await fs.access(headFile);
        initialized = true;
      } catch {
        initialized = false;
      }

      if (!initialized) {
        await fs.mkdir(mirrorDir, { recursive: true });
        await execFileAsync('git', ['init', '--bare', '-q', mirrorDir], { env: gitEnv });
        await execFileAsync(
          'git',
          ['--git-dir', mirrorDir, 'remote', 'add', 'origin', `https://github.com/${options.repo}.git`],
          { env: gitEnv },
        );
      }

      const refspecs = [
        `+refs/heads/${options.baseRef}:refs/remotes/origin/${options.baseRef}`,
        `+refs/pull/${options.prNumber}/head:refs/remotes/origin/pr-${options.prNumber}`,
      ];
      await execFileAsync('git', ['--git-dir', mirrorDir, 'fetch', '-q', '--prune', 'origin', ...refspecs], {
        env: gitEnv,
      }).catch(async () => {
        await execFileAsync(
          'git',
          ['--git-dir', mirrorDir, 'fetch', '-q', 'origin', options.baseSha, options.headSha],
          { env: gitEnv },
        );
      });

      if (!(await hasCommitObject(mirrorDir, options.baseSha))) {
        await execFileAsync(
          'git',
          ['--git-dir', mirrorDir, 'fetch', '-q', 'origin', options.baseSha],
          { env: gitEnv },
        );
      }
      if (!(await hasCommitObject(mirrorDir, options.headSha))) {
        await execFileAsync(
          'git',
          ['--git-dir', mirrorDir, 'fetch', '-q', 'origin', options.headSha],
          { env: gitEnv },
        );
      }
    });

    let mergeBase = options.baseSha;
    try {
      const { stdout } = await execFileAsync('git', [
        '--git-dir',
        mirrorDir,
        'merge-base',
        options.baseSha,
        options.headSha,
      ]);
      const trimmed = stdout.trim();
      if (trimmed) mergeBase = trimmed;
    } catch {
      mergeBase = options.baseSha;
    }

    const patchIds: string[] = [];
    try {
      const { stdout: revsRaw } = await execFileAsync('git', [
        '--git-dir',
        mirrorDir,
        'rev-list',
        `${mergeBase}..${options.headSha}`,
      ]);
      const commits = revsRaw
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, MAX_PATCH_ID_COMMITS);
      for (const sha of commits) {
        const pid = await computePatchId(mirrorDir, sha);
        if (pid) patchIds.push(pid);
      }
    } catch {
      // Gracefully keep partial/empty patch-ids if commit walk fails.
    }

    const { stdout: namesRaw } = await execFileAsync(
      'git',
      ['--git-dir', mirrorDir, 'diff', '--name-only', `${mergeBase}..${options.headSha}`],
      { maxBuffer: 2 * 1024 * 1024 },
    );
    const changedFiles = namesRaw
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);

    const { stdout: numstatRaw } = await execFileAsync(
      'git',
      ['--git-dir', mirrorDir, 'diff', '--numstat', `${mergeBase}..${options.headSha}`],
      { maxBuffer: 2 * 1024 * 1024 },
    );
    let additions = 0;
    let deletions = 0;
    for (const line of numstatRaw.split('\n')) {
      if (!line) continue;
      const [addStr, delStr, ...fileParts] = line.split('\t');
      const filePath = fileParts.join('\t');
      if (!filePath || isLockfilePath(filePath)) continue;
      const addNum = Number.parseInt(addStr ?? '0', 10);
      const delNum = Number.parseInt(delStr ?? '0', 10);
      if (Number.isFinite(addNum)) additions += addNum;
      if (Number.isFinite(delNum)) deletions += delNum;
    }

    const nonLockFiles = changedFiles.filter((f) => !isLockfilePath(f));
    let diffText = '';
    if (nonLockFiles.length > 0) {
      const { stdout: rawDiff } = await execFileAsync(
        'git',
        [
          '--git-dir',
          mirrorDir,
          'diff',
          '--unified=0',
          `${mergeBase}..${options.headSha}`,
          '--',
          ...nonLockFiles.slice(0, 100),
        ],
        { maxBuffer: 4 * 1024 * 1024 },
      ).catch(() => ({ stdout: '' }));
      diffText = rawDiff.slice(0, MAX_DIFF_SCAN_BYTES);
    }

    return {
      mirrorDir,
      mergeBase,
      patchIds,
      changedFiles,
      additions,
      deletions,
      diffText,
    };
  });
}

export interface AcquiredWorktreeSlot {
  repoRoot: string;
  slotIndex: number;
  codegraphSynced: boolean;
  release(): Promise<void>;
}

async function syncCodegraphInSlot(slotDir: string): Promise<boolean> {
  try {
    await execFileAsync('codegraph', ['unlock', slotDir]).catch(() => undefined);
    const cgDir = path.join(slotDir, '.codegraph');
    let hasIndex = false;
    try {
      await fs.access(cgDir);
      hasIndex = true;
    } catch {
      hasIndex = false;
    }

    if (hasIndex) {
      try {
        await execFileAsync('codegraph', ['sync', '-q', slotDir], { timeout: 60_000 });
        return true;
      } catch (err) {
        console.warn(
          `[worktree-slot] codegraph sync failed in ${slotDir}, re-initializing: ${(err as Error).message}`,
        );
        await execFileAsync('codegraph', ['uninit', '-f', slotDir]).catch(() => undefined);
      }
    }

    await execFileAsync('codegraph', ['init', '--yes', '--local-only', slotDir], {
      timeout: 120_000,
    });
    return true;
  } catch (err) {
    console.warn(`[worktree-slot] codegraph prep skipped for ${slotDir}: ${(err as Error).message}`);
    return false;
  }
}

/**
 * Checks out the PR head into a reusable per-repo worktree slot (`slot-0`, `slot-1`, ...),
 * preserving `.codegraph/` across runs so `codegraph sync -q` handles incremental updates/cleanup.
 */
export async function acquirePrWorktreeSlot(options: {
  repo: string;
  headSha: string;
  workspaceBaseDir?: string;
  enableCodeGraph?: boolean;
}): Promise<AcquiredWorktreeSlot> {
  const baseDir = options.workspaceBaseDir ?? process.env.AGENT_WORKSPACE_DIR ?? os.tmpdir();
  const mirrorDir = mirrorPathForRepo(baseDir, options.repo);

  let used = activeWorktreeSlots.get(options.repo);
  if (!used) {
    used = new Set<number>();
    activeWorktreeSlots.set(options.repo, used);
  }
  let slotIndex = 0;
  while (used.has(slotIndex)) {
    slotIndex += 1;
  }
  used.add(slotIndex);

  const slotDir = worktreeSlotPath(baseDir, options.repo, slotIndex);
  const releaseSlotIndex = () => {
    used!.delete(slotIndex);
  };

  try {
    await withRepoLock(options.repo, async () => {
      await fs.mkdir(path.dirname(slotDir), { recursive: true });
      await execFileAsync('git', ['--git-dir', mirrorDir, 'worktree', 'prune']).catch(
        () => undefined,
      );

      let hasGitMarker = false;
      try {
        await fs.access(path.join(slotDir, '.git'));
        hasGitMarker = true;
      } catch {
        hasGitMarker = false;
      }

      if (!hasGitMarker) {
        await fs.rm(slotDir, { recursive: true, force: true }).catch(() => undefined);
        await execFileAsync('git', [
          '--git-dir',
          mirrorDir,
          'worktree',
          'add',
          '--detach',
          '--force',
          slotDir,
          options.headSha,
        ]);
      } else {
        await execFileAsync('git', [
          '-C',
          slotDir,
          'checkout',
          '-q',
          '--force',
          '--detach',
          options.headSha,
        ]);
        await execFileAsync('git', ['-C', slotDir, 'clean', '-fdx', '-e', '.codegraph']);
      }
    });

    const codegraphSynced = options.enableCodeGraph
      ? await syncCodegraphInSlot(slotDir)
      : false;

    const release = async (): Promise<void> => {
      try {
        await execFileAsync('git', ['-C', slotDir, 'clean', '-fdx', '-e', '.codegraph']).catch(
          () => undefined,
        );
      } finally {
        releaseSlotIndex();
      }
    };

    return {
      repoRoot: slotDir,
      slotIndex,
      codegraphSynced,
      release,
    };
  } catch (err) {
    releaseSlotIndex();
    throw err;
  }
}
