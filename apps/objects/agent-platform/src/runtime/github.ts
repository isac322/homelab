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

export interface LegacyReviewSummary {
  id: number;
  userLogin: string;
  state: string;
  submittedAt: string;
  commitId: string;
  bodyPreview: string;
}

export function isBotLogin(login: string): boolean {
  const lower = login.toLowerCase();
  return lower.endsWith('[bot]') || lower === 'dependabot' || lower === 'bulgasaribot' || lower === 'haechibot';
}

export const OPEN_PULLS_PAGE_SIZE = 100;

export async function listOpenPullRequests(
  repo: string,
  token: string,
  etag?: string,
): Promise<{ notModified: boolean; etag?: string; pulls: PullRequestSummary[] }> {
  const headers = githubHeaders(token);
  if (etag) {
    headers['If-None-Match'] = etag;
  }

  const res = await fetch(
    `${GITHUB_API_BASE}/repos/${repo}/pulls?state=open&sort=updated&direction=desc&per_page=${OPEN_PULLS_PAGE_SIZE}`,
    { headers },
  );

  if (res.status === 304) {
    return { notModified: true, etag, pulls: [] };
  }
  if (!res.ok) {
    throw new Error(`GitHub listOpenPullRequests(${repo}) failed with HTTP ${res.status}`);
  }

  const data = (await res.json()) as Array<{
    number: number;
    title: string;
    state: string;
    draft: boolean;
    updated_at: string;
    html_url: string;
    user: { login: string; type?: string };
    base: { sha: string; ref: string };
    head: { sha: string; ref: string };
  }>;

  const newEtag = res.headers.get('etag') ?? undefined;
  return {
    notModified: false,
    etag: newEtag,
    pulls: data.map((p) => ({
      number: p.number,
      title: p.title,
      state: p.state,
      draft: Boolean(p.draft),
      authorLogin: p.user?.login ?? 'unknown',
      isBotAuthor: p.user?.type === 'Bot' || isBotLogin(p.user?.login ?? ''),
      isDependabot: (p.user?.login ?? '').toLowerCase().includes('dependabot'),
      baseSha: p.base.sha,
      headSha: p.head.sha,
      baseRef: p.base.ref,
      headRef: p.head.ref,
      updatedAt: p.updated_at,
      htmlUrl: p.html_url,
    })),
  };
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

export async function listLegacyHaechiReviews(
  repo: string,
  prNumber: number,
  token: string,
): Promise<LegacyReviewSummary[]> {
  const res = await fetch(
    `${GITHUB_API_BASE}/repos/${repo}/pulls/${prNumber}/reviews?per_page=50`,
    { headers: githubHeaders(token) },
  );
  if (!res.ok) {
    return [];
  }
  const reviews = (await res.json()) as Array<{
    id: number;
    state: string;
    submitted_at?: string;
    commit_id?: string;
    body?: string;
    user?: { login?: string };
  }>;

  return reviews
    .filter((r) => (r.user?.login ?? '').toLowerCase().includes('haechi'))
    .map((r) => ({
      id: r.id,
      userLogin: r.user?.login ?? 'haechibot[bot]',
      state: r.state,
      submittedAt: r.submitted_at ?? '',
      commitId: r.commit_id ?? '',
      bodyPreview: (r.body ?? '').slice(0, 400),
    }));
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
