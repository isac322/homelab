import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { DependencyUpdate } from '../context-pack/classifier.js';

const execFileAsync = promisify(execFile);

const GITHUB_API_BASE = 'https://api.github.com';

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

export interface PullRequestSnapshot extends PullRequestSummary {
  changedFiles: string[];
  unifiedDiff: string;
  dependabotUpdates: DependencyUpdate[];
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

export function parseDependabotTitle(title: string): DependencyUpdate[] {
  // Matches typical Dependabot titles like: "Bump sqlx from 0.8.2 to 0.8.6" or "build(deps): bump foo from 1.0.0 to 2.0.0"
  const match = /\bbump\s+([^\s]+)\s+from\s+([^\s]+)\s+to\s+([^\s]+)/i.exec(title);
  if (!match || !match[1]) {
    return [];
  }
  return [
    {
      name: match[1],
      fromVersion: match[2],
      toVersion: match[3],
      updateType: 'unknown',
    },
  ];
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

export async function getPullRequestSnapshot(
  repo: string,
  prNumber: number,
  token: string,
): Promise<PullRequestSnapshot> {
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

  const filesRes = await fetch(
    `${GITHUB_API_BASE}/repos/${repo}/pulls/${prNumber}/files?per_page=100`,
    { headers: githubHeaders(token) },
  );
  if (!filesRes.ok) {
    throw new Error(`GitHub listPRFiles(${repo}#${prNumber}) HTTP ${filesRes.status}`);
  }
  const files = (await filesRes.json()) as Array<{ filename: string }>;

  const diffRes = await fetch(`${GITHUB_API_BASE}/repos/${repo}/pulls/${prNumber}`, {
    headers: githubHeaders(token, 'application/vnd.github.v3.diff'),
  });
  if (!diffRes.ok) {
    throw new Error(`GitHub getPRDiff(${repo}#${prNumber}) HTTP ${diffRes.status}`);
  }
  const unifiedDiff = await diffRes.text();
  const authorLogin = pr.user?.login ?? 'unknown';
  const isDependabot = authorLogin.toLowerCase().includes('dependabot');

  return {
    number: pr.number,
    title: pr.title,
    state: pr.state,
    draft: Boolean(pr.draft),
    authorLogin,
    isBotAuthor: pr.user?.type === 'Bot' || isBotLogin(authorLogin),
    isDependabot,
    baseSha: pr.base.sha,
    headSha: pr.head.sha,
    baseRef: pr.base.ref,
    headRef: pr.head.ref,
    updatedAt: pr.updated_at,
    htmlUrl: pr.html_url,
    changedFiles: files.map((f) => f.filename),
    unifiedDiff,
    dependabotUpdates: isDependabot ? parseDependabotTitle(pr.title) : [],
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

export interface CheckedOutWorktree {
  repoRoot: string;
  patchIds: string[];
  cleanup(): Promise<void>;
}

/**
 * Checks out PR head in an ephemeral workspace directory using a short-lived read-only token
 * delivered exclusively via a 0700 GIT_ASKPASS script (never embedded in git remotes or CLI args).
 */
export async function checkoutPrWorktree(options: {
  repo: string;
  baseSha: string;
  headSha: string;
  token: string;
  workspaceBaseDir?: string;
}): Promise<CheckedOutWorktree> {
  const baseDir = options.workspaceBaseDir ?? process.env.AGENT_WORKSPACE_DIR ?? os.tmpdir();
  await fs.mkdir(baseDir, { recursive: true });
  const runDir = await fs.mkdtemp(path.join(baseDir, `pr-${crypto.randomUUID().slice(0, 8)}-`));
  const repoRoot = path.join(runDir, 'repo');
  const askpassPath = path.join(runDir, 'askpass.sh');

  // Escape token via env variable inside askpass script so token never touches disk config or argv
  await fs.writeFile(
    askpassPath,
    '#!/bin/sh\ncase "$1" in\n*Username*) printf "x-access-token\\n" ;;\n*) printf "%s\\n" "$GH_ASKPASS_TOKEN" ;;\nesac\n',
    { mode: 0o700 },
  );

  const gitEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: askpassPath,
    GH_ASKPASS_TOKEN: options.token,
  };

  const cleanup = async (): Promise<void> => {
    await fs.rm(runDir, { recursive: true, force: true }).catch(() => undefined);
  };

  try {
    await fs.mkdir(repoRoot, { recursive: true });
    await execFileAsync('git', ['init', '-q'], { cwd: repoRoot, env: gitEnv });
    await execFileAsync(
      'git',
      ['remote', 'add', 'origin', `https://github.com/${options.repo}.git`],
      { cwd: repoRoot, env: gitEnv },
    );
    await execFileAsync(
      'git',
      ['fetch', '-q', '--depth', '20', 'origin', options.baseSha, options.headSha],
      { cwd: repoRoot, env: gitEnv },
    );
    await execFileAsync('git', ['checkout', '-q', '--detach', options.headSha], {
      cwd: repoRoot,
      env: gitEnv,
    });

    // Compute per-commit patch-ids along baseSha..headSha for clean merge/rebase carryover detection.
    const patchIds: string[] = [];
    try {
      const { stdout: revsRaw } = await execFileAsync(
        'git',
        ['rev-list', `${options.baseSha}..${options.headSha}`],
        { cwd: repoRoot, env: gitEnv },
      );
      for (const sha of revsRaw.split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 20)) {
        const { stdout: diffOut } = await execFileAsync(
          'git',
          ['show', '--format=', sha],
          { cwd: repoRoot, env: gitEnv, maxBuffer: 4 * 1024 * 1024 },
        );
        if (!diffOut.trim()) continue;
        // Hash normalized commit diff lines minus index headers as deterministic patch fingerprint
        const normalized = diffOut
          .split('\n')
          .filter((l) => !l.startsWith('index '))
          .join('\n');
        patchIds.push(crypto.createHash('sha256').update(normalized).digest('hex'));
      }
    } catch {
      // Fallback gracefully on shallow/grafted commit edges
    }

    // Remove askpass script immediately after fetch so running agent tools never see it.
    await fs.rm(askpassPath, { force: true }).catch(() => undefined);
    return { repoRoot, patchIds, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}
