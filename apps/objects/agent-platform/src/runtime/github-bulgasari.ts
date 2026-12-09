import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  BULGASARI_BOT_LOGIN,
  DEFAULT_REVIEW_STATUS_CONTEXT,
  HAECHI_BOT_LOGIN,
  LABEL_CATALOG,
  MAX_VISUAL_ARTIFACTS,
  MAX_VISUAL_ARTIFACT_BYTES,
  type SecurityAdvisoryPayload,
  VISUAL_MEDIA_TYPES,
  type VisualMediaType,
  getEvictedLabelsForAdd,
  validateLabelChange,
} from '../bulgasari/contracts.js';
import type {
  PrChangeRequestSummary,
  PrFailedCheck,
  PrFindingsSnapshot,
  PrReviewThreadSummaryForRepair,
} from '../bulgasari/workflow-utils.js';
import { scanAddedBlobsForSecrets } from '../gateway/dlp.js';
import { runHardenedGit, withRepoLock } from '../gateway/git-exec.js';
import {
  GITHUB_API_BASE,
  GITHUB_GRAPHQL_URL,
  githubHeaders,
  isBotAccountLogin,
  sameLogin,
} from '../gateway/github-http.js';
import { isMaintainerLogin, listPullReviewsPaginated } from './github.js';

const SHA_RE = /^[0-9a-f]{40}$/i;
const MANAGED_PUSH_BRANCH_RE = /^bulgasaribot\/issue-[0-9]+$/;
const PR_HEAD_WAIT_MS = 30_000;
const PR_HEAD_WAIT_INTERVAL_MS = 2_000;
const PR_POST_BOUNCE_POLL_MS = 10_000;
const PENDING_STATUS_STATES = new Set(['PENDING', 'EXPECTED']);

function controlLockKey(repo: string): string {
  return `control:${repo}`;
}

export async function verifyVisualMagicHeader(
  mediaType: VisualMediaType,
  filePath: string,
): Promise<boolean> {
  const fh = await fs.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(32);
    const { bytesRead } = await fh.read(buf, 0, 32, 0);
    const prefix = buf.subarray(0, bytesRead);
    if (mediaType === 'image/png') {
      return prefix.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    }
    if (mediaType === 'image/jpeg') {
      return bytesRead >= 3 && prefix[0] === 0xff && prefix[1] === 0xd8 && prefix[2] === 0xff;
    }
    if (mediaType === 'image/gif') {
      const s = prefix.subarray(0, 6).toString('ascii');
      return s === 'GIF87a' || s === 'GIF89a';
    }
    if (mediaType === 'image/webp') {
      return (
        bytesRead >= 12 &&
        prefix.subarray(0, 4).toString('ascii') === 'RIFF' &&
        prefix.subarray(8, 12).toString('ascii') === 'WEBP'
      );
    }
    if (mediaType === 'video/webm') {
      return (
        bytesRead >= 4 &&
        prefix[0] === 0x1a &&
        prefix[1] === 0x45 &&
        prefix[2] === 0xdf &&
        prefix[3] === 0xa3
      );
    }
    if (mediaType === 'video/mp4' || mediaType === 'video/quicktime') {
      return (
        bytesRead >= 12 &&
        prefix.subarray(4, 8).toString('ascii') === 'ftyp' &&
        (mediaType === 'video/mp4' || prefix.subarray(8, 12).toString('ascii') === 'qt  ')
      );
    }
    return false;
  } finally {
    await fh.close();
  }
}

export async function postCommentReaction(params: {
  repo: string;
  targetType: 'issue_comment' | 'pull_request_review_comment';
  commentId: number;
  content: 'eyes';
  token: string;
}): Promise<void> {
  const endpoint =
    params.targetType === 'pull_request_review_comment'
      ? `${GITHUB_API_BASE}/repos/${params.repo}/pulls/comments/${params.commentId}/reactions`
      : `${GITHUB_API_BASE}/repos/${params.repo}/issues/comments/${params.commentId}/reactions`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { ...githubHeaders(params.token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: params.content }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Reaction failed HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
}

const knownLabels = new Set<string>();

async function ensureCatalogLabel(repo: string, name: string, token: string): Promise<void> {
  const key = `${repo}:${name}`;
  if (knownLabels.has(key)) return;
  const spec = LABEL_CATALOG[name];
  if (!spec) throw new Error(`Label "${name}" is not in LABEL_CATALOG`);
  const encoded = encodeURIComponent(name);
  const check = await fetch(`${GITHUB_API_BASE}/repos/${repo}/labels/${encoded}`, {
    headers: githubHeaders(token),
  });
  if (check.status === 404) {
    const createRes = await fetch(`${GITHUB_API_BASE}/repos/${repo}/labels`, {
      method: 'POST',
      headers: { ...githubHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, color: spec.color, description: spec.description }),
    });
    if (createRes.status !== 201 && createRes.status !== 422) {
      throw new Error(`Failed creating label "${name}" HTTP ${createRes.status}`);
    }
  } else if (!check.ok) {
    throw new Error(`Failed checking label "${name}" HTTP ${check.status}`);
  }
  knownLabels.add(key);
}

export async function ensureAndApplyLabels(params: {
  repo: string;
  issueNumber: number;
  add: string[];
  remove: string[];
  managed?: boolean;
  token: string;
}): Promise<{ applied: string[]; removed: string[] }> {
  const problem = validateLabelChange(params.add, params.remove, { managed: params.managed });
  if (problem) throw new Error(`Invalid label mutation: ${problem}`);

  for (const name of params.add) {
    await ensureCatalogLabel(params.repo, name, params.token);
  }

  let currentNames = new Set<string>();
  const baseUrl = `${GITHUB_API_BASE}/repos/${params.repo}/issues/${params.issueNumber}/labels`;
  if (params.add.length > 0) {
    const res = await fetch(baseUrl, {
      method: 'POST',
      headers: { ...githubHeaders(params.token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ labels: params.add }),
    });
    if (!res.ok) {
      for (const n of params.add) knownLabels.delete(`${params.repo}:${n}`);
      const text = await res.text().catch(() => '');
      throw new Error(`Apply labels HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    const data = (await res.json()) as Array<{ name?: string }>;
    currentNames = new Set(data.map((l) => l.name).filter((s): s is string => typeof s === 'string'));
  } else if (params.remove.length > 0) {
    const res = await fetch(baseUrl, { headers: githubHeaders(params.token) });
    if (res.ok) {
      const data = (await res.json()) as Array<{ name?: string }>;
      currentNames = new Set(data.map((l) => l.name).filter((s): s is string => typeof s === 'string'));
    }
  }

  const evicted = getEvictedLabelsForAdd(params.add, params.remove, currentNames);
  const toDelete = [...new Set([...params.remove, ...evicted])];
  const removed: string[] = [];
  for (const name of toDelete) {
    const delRes = await fetch(`${baseUrl}/${encodeURIComponent(name)}`, {
      method: 'DELETE',
      headers: githubHeaders(params.token),
    });
    if (delRes.ok || delRes.status === 404) {
      removed.push(name);
    } else {
      throw new Error(`Remove label "${name}" HTTP ${delRes.status}`);
    }
  }

  return { applied: [...params.add], removed };
}

export async function postIdempotentIssueComment(params: {
  repo: string;
  issueNumber: number;
  markerKey: string;
  body: string;
  token: string;
  botLogin?: string;
}): Promise<{ id: number; htmlUrl: string; created: boolean }> {
  const botLogin = params.botLogin ?? BULGASARI_BOT_LOGIN;
  const marker = `<!-- issue-agent:${params.markerKey} -->`;
  let url: string | null = `${GITHUB_API_BASE}/repos/${params.repo}/issues/${params.issueNumber}/comments?per_page=100`;
  let pages = 0;
  while (url && pages < 10) {
    pages += 1;
    const res = await fetch(url, { headers: githubHeaders(params.token) });
    if (!res.ok) {
      throw new Error(`List issue comments HTTP ${res.status}`);
    }
    const items = (await res.json()) as Array<{
      id: number;
      body?: string;
      html_url?: string;
      user?: { login?: string | null } | null;
    }>;
    const existing = items.find(
      (c) =>
        isBotAccountLogin(c.user?.login, botLogin) &&
        typeof c.body === 'string' &&
        c.body.includes(marker),
    );
    if (existing) {
      return { id: existing.id, htmlUrl: existing.html_url ?? '', created: false };
    }
    const link = res.headers.get('link') ?? '';
    const nextMatch = /<([^>]+)>;\s*rel="next"/.exec(link);
    url = nextMatch?.[1] ?? null;
  }

  const fullBody = `${marker}\n${params.body.trim()}`;
  const postRes = await fetch(
    `${GITHUB_API_BASE}/repos/${params.repo}/issues/${params.issueNumber}/comments`,
    {
      method: 'POST',
      headers: { ...githubHeaders(params.token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: fullBody }),
    },
  );
  if (!postRes.ok) {
    const text = await postRes.text().catch(() => '');
    throw new Error(`Post comment HTTP ${postRes.status}: ${text.slice(0, 200)}`);
  }
  const created = (await postRes.json()) as { id: number; html_url?: string };
  return { id: created.id, htmlUrl: created.html_url ?? '', created: true };
}

export async function createIdempotentSecurityAdvisory(params: {
  repo: string;
  issueNumber: number;
  idempotencyKey: string;
  advisory: SecurityAdvisoryPayload;
  token: string;
}): Promise<{ ghsaId: string; htmlUrl: string; created: boolean }> {
  const marker =
    `Filed by the issue agent from ${params.repo}#${params.issueNumber} (key ${params.idempotencyKey}). ` +
    'The public issue was left without comment or labels.';

  for (const state of ['draft', 'triage'] as const) {
    const res = await fetch(
      `${GITHUB_API_BASE}/repos/${params.repo}/security-advisories?state=${state}&per_page=100`,
      { headers: githubHeaders(params.token) },
    );
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { message?: string };
      throw new Error(
        `GitHub security advisory list HTTP ${res.status}${data.message ? `: ${data.message.slice(0, 200)}` : ''}`,
      );
    }
    const items = (await res.json()) as Array<{
      ghsa_id?: string;
      html_url?: string;
      description?: string;
    }>;
    const found = items.find((i) => typeof i.description === 'string' && i.description.includes(marker));
    if (found?.ghsa_id) {
      return { ghsaId: found.ghsa_id, htmlUrl: found.html_url ?? '', created: false };
    }
  }

  const createRes = await fetch(`${GITHUB_API_BASE}/repos/${params.repo}/security-advisories`, {
    method: 'POST',
    headers: { ...githubHeaders(params.token), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      summary: params.advisory.summary,
      description: `${params.advisory.description}\n\n---\n${marker}`,
      severity: params.advisory.severity,
      cwe_ids: params.advisory.cwe_ids,
      vulnerabilities: params.advisory.vulnerabilities.map((v) => ({
        package: { ecosystem: v.ecosystem, name: v.package },
        vulnerable_version_range: v.vulnerable_version_range,
        patched_versions: v.patched_versions,
      })),
    }),
  });
  if (createRes.status !== 201) {
    const data = (await createRes.json().catch(() => ({}))) as { message?: string };
    throw new Error(
      `GitHub security advisory create HTTP ${createRes.status}${data.message ? `: ${data.message.slice(0, 200)}` : ''}`,
    );
  }
  const created = (await createRes.json()) as { ghsa_id: string; html_url?: string };
  return { ghsaId: created.ghsa_id, htmlUrl: created.html_url ?? '', created: true };
}

async function ensureCleanControlBareMirror(params: {
  repo: string;
  mirrorsRoot: string;
  token: string;
  defaultBranch: string;
  branchName?: string;
  signal?: AbortSignal;
}): Promise<string> {
  const mirrorDir = path.join(params.mirrorsRoot, `${params.repo.replace('/', '__')}.git`);
  await fs.mkdir(path.dirname(mirrorDir), { recursive: true });
  try {
    await fs.access(path.join(mirrorDir, 'HEAD'));
  } catch {
    await fs.rm(mirrorDir, { recursive: true, force: true });
    const initRes = await runHardenedGit({ args: ['init', '--bare', mirrorDir], signal: params.signal });
    if (initRes.code !== 0) {
      throw new Error(`git init --bare failed: ${initRes.stderr}`);
    }
  }

  const url = `https://github.com/${params.repo}.git`;
  const refspecs = [`+refs/heads/${params.defaultBranch}:refs/heads/${params.defaultBranch}`];
  if (params.branchName) {
    refspecs.push(`+refs/heads/${params.branchName}:refs/remotes/origin/${params.branchName}`);
  }
  const fetchRes = await runHardenedGit({
    args: ['--git-dir', mirrorDir, 'fetch', '--quiet', '--no-tags', '--', url, ...refspecs],
    token: params.token,
    timeoutMs: 180_000,
    signal: params.signal,
  });
  if (fetchRes.code !== 0) {
    // Retry with only default branch if issue branch doesn't exist remotely yet.
    const fallbackFetch = await runHardenedGit({
      args: [
        '--git-dir',
        mirrorDir,
        'fetch',
        '--quiet',
        '--no-tags',
        '--',
        url,
        `+refs/heads/${params.defaultBranch}:refs/heads/${params.defaultBranch}`,
      ],
      token: params.token,
      timeoutMs: 180_000,
      signal: params.signal,
    });
    if (fallbackFetch.code !== 0) {
      throw new Error(`git fetch ${params.repo} failed: ${fallbackFetch.stderr}`);
    }
  }
  return mirrorDir;
}

const VISUAL_EVIDENCE_SECTION_RE =
  /(?<start><!-- issue-agent:visual-evidence:pr-\d+-head-[0-9a-f]{40} -->)[\s\S]*?<!-- issue-agent:visual-evidence-end:pr-\d+-head-[0-9a-f]{40} -->/g;

export function preserveVisualEvidenceSections(existingBody: string, requestedBody: string): string {
  const sections: string[] = [];
  for (const m of existingBody.matchAll(VISUAL_EVIDENCE_SECTION_RE)) {
    const startTag = m.groups?.start;
    if (startTag && !requestedBody.includes(startTag)) {
      sections.push(m[0]);
    }
  }
  if (sections.length === 0) return requestedBody;
  const suffix = sections.join('\n\n');
  return requestedBody.trim() ? `${requestedBody.trimEnd()}\n\n${suffix}` : suffix;
}

export async function pushBundleAndUpsertPullRequest(params: {
  repo: string;
  issueNumber: number;
  branchName: string;
  defaultBranch: string;
  baseSha: string;
  expectedHeadSha: string;
  expectedRemoteOldSha: string | null;
  bundleFilePath: string;
  title: string;
  body: string;
  existingPrNumber?: number;
  mirrorsRoot: string;
  token: string;
  signal?: AbortSignal;
}): Promise<{ prNumber: number; url: string; headSha: string; created: boolean }> {
  if (!MANAGED_PUSH_BRANCH_RE.test(params.branchName)) {
    throw new Error(`Refusing push to non-managed branch "${params.branchName}"`);
  }
  if (!SHA_RE.test(params.expectedHeadSha) || !SHA_RE.test(params.baseSha)) {
    throw new Error('Invalid baseSha or expectedHeadSha');
  }

  const owner = params.repo.split('/', 1)[0]!;
  const findOpenPr = async (): Promise<Record<string, unknown> | null> => {
    if (params.existingPrNumber) {
      const res = await fetch(
        `${GITHUB_API_BASE}/repos/${params.repo}/pulls/${params.existingPrNumber}`,
        { headers: githubHeaders(params.token), signal: params.signal },
      );
      if (res.ok) {
        const obj = (await res.json()) as Record<string, unknown>;
        if (obj.state === 'open') return obj;
      }
    }
    const q = new URLSearchParams({ state: 'open', head: `${owner}:${params.branchName}` });
    const res = await fetch(`${GITHUB_API_BASE}/repos/${params.repo}/pulls?${q.toString()}`, {
      headers: githubHeaders(params.token),
      signal: params.signal,
    });
    if (!res.ok) throw new Error(`List open PRs HTTP ${res.status}`);
    const arr = (await res.json()) as Array<Record<string, unknown>>;
    return arr[0] ?? null;
  };

  return withRepoLock(controlLockKey(params.repo), async () => {
    const mirrorDir = await ensureCleanControlBareMirror({
      repo: params.repo,
      mirrorsRoot: params.mirrorsRoot,
      token: params.token,
      defaultBranch: params.defaultBranch,
      branchName: params.branchName,
      signal: params.signal,
    });

    // Check remote branch head hasn't diverged unexpectedly.
    const remoteRefRes = await runHardenedGit({
      args: [
        'ls-remote',
        '--heads',
        '--',
        `https://github.com/${params.repo}.git`,
        params.branchName,
      ],
      token: params.token,
      signal: params.signal,
    });
    if (remoteRefRes.code !== 0) {
      throw new Error(`git ls-remote failed: ${remoteRefRes.stderr}`);
    }
    const remoteShaLine = remoteRefRes.stdout.trim().split('\n').filter(Boolean)[0];
    const currentRemoteSha = remoteShaLine ? remoteShaLine.split(/\s+/)[0] ?? null : null;

    if (
      params.expectedRemoteOldSha &&
      currentRemoteSha &&
      currentRemoteSha !== params.expectedRemoteOldSha &&
      currentRemoteSha !== params.expectedHeadSha
    ) {
      // If a previous bounce rewind left remote at open PR head.sha, allow forward restore
      // after unbundling confirms currentRemoteSha is an ancestor of expectedHeadSha.
      const openPr = await findOpenPr().catch(() => null);
      const openPrHeadSha = (openPr?.head as { sha?: string } | undefined)?.sha ?? null;
      if (openPrHeadSha !== currentRemoteSha) {
        throw new Error(
          `superseded: remote branch ${params.branchName} moved from ${params.expectedRemoteOldSha} to ${currentRemoteSha}`,
        );
      }
    }
    if (!params.expectedRemoteOldSha && currentRemoteSha && currentRemoteSha !== params.expectedHeadSha) {
      throw new Error(
        `superseded: remote branch ${params.branchName} already exists at ${currentRemoteSha}`,
      );
    }

    if (currentRemoteSha !== params.expectedHeadSha) {
      const verifyRes = await runHardenedGit({
        args: ['--git-dir', mirrorDir, 'bundle', 'verify', params.bundleFilePath],
        signal: params.signal,
      });
      if (verifyRes.code !== 0) {
        throw new Error(`git bundle verify failed: ${verifyRes.stderr}`);
      }
      const unbundleRes = await runHardenedGit({
        args: [
          '--git-dir',
          mirrorDir,
          'fetch',
          '--quiet',
          params.bundleFilePath,
          `+refs/heads/${params.branchName}:refs/heads/${params.branchName}`,
        ],
        allowFileProtocol: true,
        signal: params.signal,
      });
      if (unbundleRes.code !== 0) {
        throw new Error(`git bundle fetch failed: ${unbundleRes.stderr}`);
      }

      const tipRes = await runHardenedGit({
        args: ['--git-dir', mirrorDir, 'rev-parse', '--verify', `refs/heads/${params.branchName}`],
        signal: params.signal,
      });
      const unbundledTip = tipRes.stdout.trim();
      if (unbundledTip !== params.expectedHeadSha) {
        throw new Error(
          `Unbundled tip ${unbundledTip} does not match expectedHeadSha ${params.expectedHeadSha}`,
        );
      }

      const defaultTipRes = await runHardenedGit({
        args: ['--git-dir', mirrorDir, 'rev-parse', '--verify', `refs/heads/${params.defaultBranch}`],
        signal: params.signal,
      });
      const authoritativeDefaultSha = defaultTipRes.stdout.trim();
      if (!SHA_RE.test(authoritativeDefaultSha)) {
        throw new Error(`Unable to resolve authoritative defaultBranch HEAD for ${params.defaultBranch}`);
      }
      if (params.expectedHeadSha === authoritativeDefaultSha || params.baseSha === params.expectedHeadSha) {
        throw new Error(`Refusing empty or zero-diff push at head ${params.expectedHeadSha}`);
      }
      const mergeBaseRes = await runHardenedGit({
        args: ['--git-dir', mirrorDir, 'merge-base', authoritativeDefaultSha, params.expectedHeadSha],
        signal: params.signal,
      });
      const authoritativeBaseSha = mergeBaseRes.stdout.trim();
      if (mergeBaseRes.code !== 0 || !SHA_RE.test(authoritativeBaseSha) || authoritativeBaseSha === params.expectedHeadSha) {
        throw new Error(
          `Unable to verify merge-base between ${params.defaultBranch} (${authoritativeDefaultSha}) and ${params.expectedHeadSha}`,
        );
      }

      await scanAddedBlobsForSecrets({
        mirrorDir,
        baseSha: authoritativeBaseSha,
        headSha: params.expectedHeadSha,
      });

      if (currentRemoteSha) {
        const hasRemoteObj = await runHardenedGit({
          args: ['--git-dir', mirrorDir, 'cat-file', '-e', `${currentRemoteSha}^{commit}`],
          signal: params.signal,
        });
        if (hasRemoteObj.code !== 0) {
          const remoteFetchRes = await runHardenedGit({
            args: [
              '--git-dir',
              mirrorDir,
              'fetch',
              '--quiet',
              '--no-tags',
              '--',
              `https://github.com/${params.repo}.git`,
              `+refs/heads/${params.branchName}:refs/remotes/origin/${params.branchName}`,
            ],
            token: params.token,
            timeoutMs: 180_000,
            signal: params.signal,
          });
          if (remoteFetchRes.code !== 0) {
            throw new Error(
              `Unable to fetch remote commit ${currentRemoteSha} for ancestry check: ${remoteFetchRes.stderr}`,
            );
          }
        }
        const ancCheck = await runHardenedGit({
          args: ['--git-dir', mirrorDir, 'merge-base', '--is-ancestor', currentRemoteSha, params.expectedHeadSha],
          signal: params.signal,
        });
        if (ancCheck.code !== 0) {
          throw new Error(
            `Refusing non-fast-forward push: remote ${currentRemoteSha} is not an ancestor of ${params.expectedHeadSha}`,
          );
        }
      }

      const pushArgs = [
        '--git-dir',
        mirrorDir,
        'push',
        '--quiet',
        '--porcelain',
        '--no-verify',
      ];
      if (currentRemoteSha) {
        pushArgs.push(`--force-with-lease=refs/heads/${params.branchName}:${currentRemoteSha}`);
      }
      pushArgs.push(
        '--',
        `https://github.com/${params.repo}.git`,
        `${params.expectedHeadSha}:refs/heads/${params.branchName}`,
      );
      const pushRes = await runHardenedGit({
        args: pushArgs,
        token: params.token,
        timeoutMs: 180_000,
        signal: params.signal,
      });
      if (pushRes.code !== 0) {
        throw new Error(`non_fast_forward or push_failed: ${pushRes.stderr || pushRes.stdout}`);
      }
    }

    // Upsert Pull Request + await GitHub PR head propagation (+ hardened stale_sha bounce fallback).
    let pr = await findOpenPr();
    let created = false;
    if (!pr) {
      const createRes = await fetch(`${GITHUB_API_BASE}/repos/${params.repo}/pulls`, {
        method: 'POST',
        headers: { ...githubHeaders(params.token), 'Content-Type': 'application/json' },
        signal: params.signal,
        body: JSON.stringify({
          title: params.title.trim().slice(0, 256),
          body: params.body,
          head: params.branchName,
          base: params.defaultBranch,
          draft: false,
        }),
      });
      if (createRes.status === 201) {
        pr = (await createRes.json()) as Record<string, unknown>;
        created = true;
      } else if (createRes.status === 422) {
        pr = await findOpenPr();
      }
      if (!pr) {
        const txt = await createRes.text().catch(() => '');
        throw new Error(`PR create HTTP ${createRes.status}: ${txt.slice(0, 250)}`);
      }
    }

    const prNumber = pr.number as number;
    if (!created) {
      let latestPrHeadSha = (pr.head as { sha?: string } | undefined)?.sha ?? '';
      if (latestPrHeadSha !== params.expectedHeadSha) {
        const pollPrHead = async (durationMs: number): Promise<boolean> => {
          const waitUntil = Date.now() + durationMs;
          while (Date.now() < waitUntil) {
            if (params.signal?.aborted) {
              throw new Error('Aborted while awaiting PR head sync');
            }
            await new Promise((r) => setTimeout(r, PR_HEAD_WAIT_INTERVAL_MS));
            const checkRes = await fetch(`${GITHUB_API_BASE}/repos/${params.repo}/pulls/${prNumber}`, {
              headers: githubHeaders(params.token),
              signal: params.signal,
            });
            if (checkRes.ok) {
              const latest = (await checkRes.json()) as Record<string, unknown>;
              const sha = (latest.head as { sha?: string } | undefined)?.sha ?? '';
              if (sha) latestPrHeadSha = sha;
              if (sha === params.expectedHeadSha) {
                pr = latest;
                return true;
              }
            }
          }
          return false;
        };

        const synced = await pollPrHead(PR_HEAD_WAIT_MS);
        if (!synced && latestPrHeadSha && SHA_RE.test(latestPrHeadSha)) {
          // GitHub async PR-head desync fallback: bounce ancestor head with lease, then restore.
          const anc = await runHardenedGit({
            args: ['--git-dir', mirrorDir, 'merge-base', '--is-ancestor', latestPrHeadSha, params.expectedHeadSha],
            signal: params.signal,
          });
          if (anc.code === 0) {
            const rewindRes = await runHardenedGit({
              args: [
                '--git-dir',
                mirrorDir,
                'push',
                '--quiet',
                '--no-verify',
                `--force-with-lease=refs/heads/${params.branchName}:${params.expectedHeadSha}`,
                '--',
                `https://github.com/${params.repo}.git`,
                `${latestPrHeadSha}:refs/heads/${params.branchName}`,
              ],
              token: params.token,
              signal: params.signal,
            });
            if (rewindRes.code !== 0) {
              throw new Error(
                `stale_sha bounce rewind failed at ${latestPrHeadSha}: ${rewindRes.stderr || rewindRes.stdout}`,
              );
            }

            const backoffsMs = [0, 2_000, 5_000];
            let restoreRes: { code: number; stdout: string; stderr: string } = {
              code: 1,
              stdout: '',
              stderr: 'not executed',
            };
            for (const waitMs of backoffsMs) {
              if (waitMs > 0) {
                await new Promise((r) => setTimeout(r, waitMs));
              }
              restoreRes = await runHardenedGit({
                args: [
                  '--git-dir',
                  mirrorDir,
                  'push',
                  '--quiet',
                  '--no-verify',
                  `--force-with-lease=refs/heads/${params.branchName}:${latestPrHeadSha}`,
                  '--',
                  `https://github.com/${params.repo}.git`,
                  `${params.expectedHeadSha}:refs/heads/${params.branchName}`,
                ],
                token: params.token,
                signal: params.signal,
              });
              if (restoreRes.code === 0) break;
            }
            if (restoreRes.code !== 0) {
              throw new Error(
                `stale_sha bounce forward push failed after rewind to ${latestPrHeadSha}: ${restoreRes.stderr || restoreRes.stdout}`,
              );
            }
            await pollPrHead(PR_POST_BOUNCE_POLL_MS).catch(() => false);
          }
        }
      }

      const priorBody = typeof pr.body === 'string' ? pr.body : '';
      const mergedBody = preserveVisualEvidenceSections(priorBody, params.body).slice(0, 60_000);
      const patchRes = await fetch(`${GITHUB_API_BASE}/repos/${params.repo}/pulls/${prNumber}`, {
        method: 'PATCH',
        headers: { ...githubHeaders(params.token), 'Content-Type': 'application/json' },
        signal: params.signal,
        body: JSON.stringify({
          title: params.title.trim().slice(0, 256),
          body: mergedBody,
        }),
      });
      if (!patchRes.ok) {
        const txt = await patchRes.text().catch(() => '');
        throw new Error(`PR update HTTP ${patchRes.status}: ${txt.slice(0, 200)}`);
      }
      pr = (await patchRes.json()) as Record<string, unknown>;
    }

    return {
      prNumber,
      url: String(pr.html_url ?? `https://github.com/${params.repo}/pull/${prNumber}`),
      headSha: params.expectedHeadSha,
      created,
    };
  });
}

export interface StagedVisualArtifactInput {
  id: string;
  role: 'before' | 'after' | 'control';
  relpath: string;
  sha256: string;
  bytes: number;
  media_type: VisualMediaType;
  source_sha: string;
  caption: string;
  localFilePath: string;
}

export async function publishVisualEvidenceBranchAndPatchPr(params: {
  repo: string;
  prNumber: number;
  headSha: string;
  defaultBranch: string;
  bodyIntro: string;
  artifacts: StagedVisualArtifactInput[];
  reuseExisting: boolean;
  mirrorsRoot: string;
  tempDir: string;
  token: string;
}): Promise<{ evidenceUrl: string; bodyUpdated: boolean }> {
  if (params.artifacts.length === 0 || params.artifacts.length > MAX_VISUAL_ARTIFACTS) {
    throw new Error('Visual artifact count out of range');
  }
  const marker = `pr-${params.prNumber}-head-${params.headSha}`;
  const ref = `issue-agent-visual/${marker}`;
  const markerText = `Marker: <!-- issue-agent:visual-evidence:${marker} -->`;

  return withRepoLock(controlLockKey(params.repo), async () => {
    const mirrorDir = await ensureCleanControlBareMirror({
      repo: params.repo,
      mirrorsRoot: params.mirrorsRoot,
      token: params.token,
      defaultBranch: params.defaultBranch,
    });

    const tempMirrorRefs = [`refs/remotes/origin/${marker}-head`];
    const url = `https://github.com/${params.repo}.git`;
    try {
      // Fetch exact PR head commit into mirror so read-tree works cleanly.
      await runHardenedGit({
        args: ['--git-dir', mirrorDir, 'fetch', '--quiet', '--no-tags', '--', url, `+${params.headSha}:refs/remotes/origin/${marker}-head`],
        token: params.token,
      });

      // Re-verify bytes, sha256, magic header, and source_sha ancestry.
      const indexed: Array<{ item: StagedVisualArtifactInput; blobSha: string; repoPath: string }> = [];
      for (const item of params.artifacts) {
        if (item.bytes <= 0 || item.bytes > MAX_VISUAL_ARTIFACT_BYTES || !VISUAL_MEDIA_TYPES.includes(item.media_type)) {
          throw new Error(`Invalid visual artifact metadata for ${item.id}`);
        }
        if (!(await verifyVisualMagicHeader(item.media_type, item.localFilePath))) {
          throw new Error(`Visual artifact magic bytes mismatch for ${item.id} (${item.media_type})`);
        }
        const buf = await fs.readFile(item.localFilePath);
        const actualHash = crypto.createHash('sha256').update(buf).digest('hex');
        if (buf.length !== item.bytes || actualHash !== item.sha256) {
          throw new Error(`Visual artifact digest/bytes mismatch for ${item.id}`);
        }
        if (item.source_sha !== params.headSha) {
          const srcRef = `refs/remotes/origin/src-${item.id}`;
          tempMirrorRefs.push(srcRef);
          await runHardenedGit({
            args: ['--git-dir', mirrorDir, 'fetch', '--quiet', '--no-tags', '--', url, `+${item.source_sha}:${srcRef}`],
            token: params.token,
          });
          const anc = await runHardenedGit({
            args: ['--git-dir', mirrorDir, 'merge-base', '--is-ancestor', item.source_sha, params.headSha],
          });
          if (anc.code !== 0) {
            throw new Error(`Visual artifact ${item.id} source_sha ${item.source_sha} is not ancestor of ${params.headSha}`);
          }
        }
        const hashObj = await runHardenedGit({
          args: ['--git-dir', mirrorDir, 'hash-object', '-w', '--', item.localFilePath],
        });
        if (hashObj.code !== 0) throw new Error(`hash-object failed: ${hashObj.stderr}`);
        const base = path.basename(item.relpath).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 160) || 'artifact';
        const repoPath = `.issue-agent/visual-evidence/pr-${params.prNumber}/${params.headSha}/${item.id}-${base}`;
        indexed.push({ item, blobSha: hashObj.stdout.trim(), repoPath });
      }

      // Check existing remote visual ref
      const lsRemote = await runHardenedGit({
        args: ['ls-remote', '--', url, `refs/heads/${ref}`],
        token: params.token,
      });
      if (lsRemote.code !== 0) {
        throw new Error(`git ls-remote failed for visual ref ${ref}: ${lsRemote.stderr.trim() || `exit ${lsRemote.code}`}`);
      }
      const remoteCommit = lsRemote.stdout.trim().split(/\s+/)[0] || null;
      let alreadyPublished = false;

      if (!remoteCommit || !params.reuseExisting) {
        const idxPath = path.join(params.tempDir, `visual-index-${crypto.randomUUID()}.idx`);
        let treeSha = '';
        try {
          const rt = await runHardenedGit({
            args: ['--git-dir', mirrorDir, 'read-tree', params.headSha],
            extraEnv: { GIT_INDEX_FILE: idxPath },
          });
          if (rt.code !== 0) throw new Error(`read-tree failed: ${rt.stderr}`);
          for (const entry of indexed) {
            const ui = await runHardenedGit({
              args: [
                '--git-dir',
                mirrorDir,
                'update-index',
                '--add',
                '--cacheinfo',
                `100644,${entry.blobSha},${entry.repoPath}`,
              ],
              extraEnv: { GIT_INDEX_FILE: idxPath },
            });
            if (ui.code !== 0) throw new Error(`update-index failed: ${ui.stderr}`);
          }
          const wt = await runHardenedGit({
            args: ['--git-dir', mirrorDir, 'write-tree'],
            extraEnv: { GIT_INDEX_FILE: idxPath },
          });
          if (wt.code !== 0) throw new Error(`write-tree failed: ${wt.stderr}`);
          treeSha = wt.stdout.trim();
        } finally {
          await fs.rm(idxPath, { force: true }).catch(() => undefined);
        }

        const msgLines = [
          'Issue-agent visual evidence',
          '',
          markerText,
          `Head: ${params.headSha}`,
          ...indexed.map(
            (e) => `Artifact: ${e.item.id} ${e.item.sha256} ${e.blobSha} ${e.repoPath}`,
          ),
        ];
        const ct = await runHardenedGit({
          args: ['--git-dir', mirrorDir, 'commit-tree', treeSha, '-p', params.headSha, '-F', '-'],
          extraEnv: {
            GIT_AUTHOR_NAME: 'bulgasaribot[bot]',
            GIT_AUTHOR_EMAIL: '333478113+bulgasaribot[bot]@users.noreply.github.com',
            GIT_COMMITTER_NAME: 'bulgasaribot[bot]',
            GIT_COMMITTER_EMAIL: '333478113+bulgasaribot[bot]@users.noreply.github.com',
          },
          stdinText: `${msgLines.join('\n')}\n`,
        });
        if (ct.code !== 0) throw new Error(`commit-tree failed: ${ct.stderr}`);
        const commitSha = ct.stdout.trim();

        const pushArgs = [
          '--git-dir',
          mirrorDir,
          'push',
          '--quiet',
          '--porcelain',
          '--no-verify',
          ...(remoteCommit ? [`--force-with-lease=refs/heads/${ref}:${remoteCommit}`] : []),
          '--',
          url,
          `${commitSha}:refs/heads/${ref}`,
        ];
        const pushRes = await runHardenedGit({ args: pushArgs, token: params.token, timeoutMs: 120_000 });
        if (pushRes.code !== 0) throw new Error(`push evidence ref failed: ${pushRes.stderr}`);
      } else {
        alreadyPublished = true;
      }

      const encodedRef = encodeURIComponent(ref).replace(/%2F/g, '/');
      const evidenceUrl = `https://github.com/${params.repo}/tree/${encodedRef}`;
      const begin = `<!-- issue-agent:visual-evidence:${marker} -->`;
      const end = `<!-- issue-agent:visual-evidence-end:${marker} -->`;
      const sectionLines = [
        begin,
        '## Visual evidence',
        '',
        params.bodyIntro.trim(),
        '',
        'Videos open from the evidence link; images open in GitHub.',
        ...indexed.map((e) => {
          const blobUrl = `https://github.com/${params.repo}/blob/${encodedRef}/${e.repoPath.split('/').map(encodeURIComponent).join('/')}`;
          const label = e.item.role.charAt(0).toUpperCase() + e.item.role.slice(1);
          const cap = e.item.caption.replace(/\n+/g, ' ');
          return `- ${label}: ${cap} ([Open in GitHub](${blobUrl}))`;
        }),
        `- [Open evidence ref](${evidenceUrl})`,
        end,
      ];
      const section = sectionLines.join('\n');

      const prRes = await fetch(`${GITHUB_API_BASE}/repos/${params.repo}/pulls/${params.prNumber}`, {
        headers: githubHeaders(params.token),
      });
      if (!prRes.ok) throw new Error(`Read PR for visual section HTTP ${prRes.status}`);
      const pr = (await prRes.json()) as { body?: string | null; head?: { sha?: string } };
      if (pr.head?.sha !== params.headSha) {
        throw new Error(`PR head moved to ${pr.head?.sha} while embedding visual evidence`);
      }
      const priorBody = pr.body ?? '';
      const existingPattern = new RegExp(
        `${begin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${end.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
      );
      let updatedBody = priorBody;
      if (alreadyPublished && existingPattern.test(priorBody)) {
        updatedBody = priorBody;
      } else if (existingPattern.test(priorBody)) {
        updatedBody = priorBody.replace(existingPattern, () => section);
      } else {
        updatedBody = priorBody.trim() ? `${priorBody.trimEnd()}\n\n${section}` : section;
      }

      let bodyUpdated = false;
      if (updatedBody !== priorBody) {
        const patchRes = await fetch(`${GITHUB_API_BASE}/repos/${params.repo}/pulls/${params.prNumber}`, {
          method: 'PATCH',
          headers: { ...githubHeaders(params.token), 'Content-Type': 'application/json' },
          body: JSON.stringify({ body: updatedBody }),
        });
        if (!patchRes.ok) {
          throw new Error(`Patch PR body with visual evidence HTTP ${patchRes.status}`);
        }
        bodyUpdated = true;
      }

      return { evidenceUrl, bodyUpdated };
    } finally {
      for (const tempRef of tempMirrorRefs) {
        await runHardenedGit({
          args: ['--git-dir', mirrorDir, 'update-ref', '-d', tempRef],
        }).catch(() => undefined);
      }
    }
  });
}

const PR_STATE_QUERY = `
query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name target { oid } }
    pullRequest(number: $number) {
      number title body state isDraft headRefName headRefOid baseRefName baseRefOid
      mergeable mergeStateStatus reviewDecision
      commits(last: 1) {
        nodes { commit {
          oid
          statusCheckRollup {
            state
            contexts(first: 100, after: $after) {
              pageInfo { hasNextPage endCursor }
              nodes {
                __typename
                ... on CheckRun { name status conclusion detailsUrl }
                ... on StatusContext { context state description targetUrl }
              }
            }
          }
        } }
      }
    }
  }
}`;

const PR_THREADS_QUERY = `
query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 50, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id isResolved isOutdated path line
          comments(first: 100) { nodes { databaseId author { login } body } }
        }
      }
    }
  }
}`;

export interface FullPrReconciliationState {
  prNumber: number;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  draft: boolean;
  known: boolean;
  ready: boolean;
  checksPending: boolean;
  mergeable: string;
  mergeState: string;
  reviewStatusState: 'SUCCESS' | 'PENDING' | 'FAILURE' | 'MISSING';
  reviewStatusFailed: boolean;
  expectsHaechiReview: boolean;
  headSha: string;
  headBranch: string;
  baseSha: string;
  baseBranch: string;
  defaultBranch: string;
  defaultSha: string;
  title: string;
  body: string;
  url: string;
  findings: PrFindingsSnapshot;
}

export function isPrReconciliationMergeReady(params: {
  known: boolean;
  state: string;
  draft: boolean;
  mergeable: string;
  mergeState: string;
  checksPending: boolean;
  failedCheckCount: number;
  reviewStatusFailed: boolean;
  reviewStatusState?: 'SUCCESS' | 'PENDING' | 'FAILURE' | 'MISSING';
  expectsHaechiReview?: boolean;
  changeRequestCount: number;
  reviewThreadCount: number;
}): boolean {
  const expectsHaechi = params.expectsHaechiReview ?? true;
  const reviewGateOk = !expectsHaechi
    ? !params.reviewStatusFailed
    : !params.reviewStatusFailed &&
      (params.reviewStatusState === undefined || params.reviewStatusState === 'SUCCESS');
  return (
    params.known &&
    params.state === 'OPEN' &&
    !params.draft &&
    params.mergeable === 'MERGEABLE' &&
    params.mergeState === 'CLEAN' &&
    !params.checksPending &&
    params.failedCheckCount === 0 &&
    reviewGateOk &&
    params.changeRequestCount === 0 &&
    params.reviewThreadCount === 0
  );
}

export async function getFullPrReconciliationState(params: {
  repo: string;
  prNumber: number;
  token: string;
  projectOwner?: string;
  expectsHaechiReview?: boolean;
}): Promise<FullPrReconciliationState> {
  const [owner, name] = params.repo.split('/', 2);
  if (!owner || !name) throw new Error(`Invalid repo slug "${params.repo}"`);
  const reviewContext = DEFAULT_REVIEW_STATUS_CONTEXT;

  let after: string | null = null;
  let prNode: Record<string, unknown> | null = null;
  let defaultBranchRef: { name?: string; target?: { oid?: string } } | null = null;
  const checks: Array<Record<string, unknown>> = [];
  let observedPair: string | null = null;

  for (let page = 0; page < 10; page += 1) {
    const gqlRes = await fetch(GITHUB_GRAPHQL_URL, {
      method: 'POST',
      headers: { ...githubHeaders(params.token), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query: PR_STATE_QUERY,
        variables: { owner, name, number: params.prNumber, after },
      }),
    });
    if (!gqlRes.ok) throw new Error(`GraphQL PR_STATE_QUERY HTTP ${gqlRes.status}`);
    const payload = (await gqlRes.json()) as {
      data?: {
        repository?: {
          defaultBranchRef?: { name?: string; target?: { oid?: string } };
          pullRequest?: Record<string, unknown>;
        };
      };
      errors?: Array<{ message?: string }>;
    };
    if (payload.errors?.length) {
      throw new Error(`GraphQL PR_STATE_QUERY error: ${payload.errors.map((e) => e.message).join('; ')}`);
    }
    const repository = payload.data?.repository;
    defaultBranchRef = repository?.defaultBranchRef ?? null;
    prNode = repository?.pullRequest ?? null;
    if (!prNode || !SHA_RE.test(String(prNode.headRefOid ?? ''))) {
      throw new Error(`PR #${params.prNumber} state unavailable`);
    }
    const pair = `${prNode.headRefOid}:${prNode.baseRefOid}`;
    if (observedPair && observedPair !== pair) {
      throw new Error('PR head moved during check rollup pagination');
    }
    observedPair = pair;
    const commits = ((prNode.commits as { nodes?: Array<{ commit?: Record<string, unknown> }> })?.nodes) ?? [];
    const lastCommit = commits[commits.length - 1]?.commit;
    if (lastCommit && lastCommit.oid !== prNode.headRefOid) {
      throw new Error('PR commit statusCheckRollup is stale');
    }
    const rollup = (lastCommit?.statusCheckRollup as Record<string, unknown> | undefined) ?? {};
    const contexts = (rollup.contexts as { pageInfo?: { hasNextPage?: boolean; endCursor?: string }; nodes?: Array<Record<string, unknown>> }) ?? {};
    for (const c of contexts.nodes ?? []) checks.push(c);
    if (!contexts.pageInfo?.hasNextPage || !contexts.pageInfo.endCursor) break;
    after = contexts.pageInfo.endCursor;
  }

  const restRes = await fetch(`${GITHUB_API_BASE}/repos/${params.repo}/pulls/${params.prNumber}`, {
    headers: githubHeaders(params.token),
  });
  if (!restRes.ok) throw new Error(`REST GET PR #${params.prNumber} HTTP ${restRes.status}`);
  const rest = (await restRes.json()) as {
    state?: string;
    html_url?: string;
    head?: { sha?: string; repo?: { full_name?: string } };
    base?: { sha?: string };
  };

  const headSha = String(prNode!.headRefOid);
  const consistent =
    rest.head?.sha === headSha &&
    rest.head?.repo?.full_name === params.repo &&
    rest.base?.sha === prNode!.baseRefOid &&
    String(rest.state ?? '').toUpperCase() === String(prNode!.state ?? '');

  const mergeable = String(prNode!.mergeable ?? '');
  const mergeState = String(prNode!.mergeStateStatus ?? '');
  const prStateStr = String(prNode!.state ?? 'OPEN') as 'OPEN' | 'CLOSED' | 'MERGED';
  const isDraft = Boolean(prNode!.isDraft);

  const known =
    consistent &&
    (mergeable === 'MERGEABLE' || mergeable === 'CONFLICTING') &&
    mergeState !== '' &&
    mergeState !== 'UNKNOWN';

  let checksPending = checks.some((c) =>
    'context' in c
      ? PENDING_STATUS_STATES.has(String(c.state ?? ''))
      : String(c.status ?? '') !== 'COMPLETED',
  );

  let reviewStatusFailed = false;
  let reviewStatusState: 'SUCCESS' | 'PENDING' | 'FAILURE' | 'MISSING' = 'MISSING';
  const failedChecks: PrFailedCheck[] = [];
  for (const c of checks) {
    const state = String(c.state ?? '');
    if (c.context === reviewContext) {
      if (state === 'SUCCESS') {
        reviewStatusState = 'SUCCESS';
      } else if (state === 'FAILURE' || state === 'ERROR') {
        reviewStatusFailed = true;
        reviewStatusState = 'FAILURE';
      } else {
        reviewStatusState = 'PENDING';
      }
      continue;
    }
    const conclusion = String(c.conclusion ?? '');
    if (
      state === 'FAILURE' ||
      state === 'ERROR' ||
      ['FAILURE', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE'].includes(
        conclusion,
      )
    ) {
      failedChecks.push({
        name: String(c.name ?? c.context ?? 'check'),
        conclusionOrState: conclusion || state,
        detailsUrl: typeof c.detailsUrl === 'string' ? c.detailsUrl : typeof c.targetUrl === 'string' ? c.targetUrl : undefined,
      });
    }
  }
  const expectsHaechiReview = params.expectsHaechiReview ?? true;
  if (
    expectsHaechiReview &&
    prStateStr === 'OPEN' &&
    !isDraft &&
    known &&
    (reviewStatusState === 'MISSING' || reviewStatusState === 'PENDING')
  ) {
    checksPending = true;
  }

  const isHaechiActor = (login: string): boolean => isBotAccountLogin(login, HAECHI_BOT_LOGIN);
  const isBulgasariActor = (login: string): boolean => isBotAccountLogin(login, BULGASARI_BOT_LOGIN);

  const reviewerTrustCache = new Map<string, boolean>();
  const isTrustedPrReviewer = async (login: string): Promise<boolean> => {
    if (!login) return false;
    if (isHaechiActor(login)) return true;
    const lower = login.toLowerCase();
    const cached = reviewerTrustCache.get(lower);
    if (cached !== undefined) return cached;
    const trusted = await isMaintainerLogin(
      params.repo,
      login,
      params.projectOwner ?? owner,
      params.token,
      { throwOnTransient: true },
    );
    reviewerTrustCache.set(lower, trusted);
    return trusted;
  };

  // Latest reviews per author (paginated)
  const reviews = await listPullReviewsPaginated(params.repo, params.prNumber, params.token);

  const latestByAuthor = new Map<string, (typeof reviews)[number]>();
  for (const r of reviews) {
    const author = r.user?.login;
    if (author && (r.state === 'APPROVED' || r.state === 'CHANGES_REQUESTED' || r.state === 'DISMISSED')) {
      latestByAuthor.set(author, r);
    }
  }

  const changeRequests: PrChangeRequestSummary[] = [];
  let triggeredByReviewerBot = false;
  for (const [author, r] of latestByAuthor) {
    if (r.state !== 'CHANGES_REQUESTED') continue;
    if (isHaechiActor(author) && reviewStatusState === 'SUCCESS') {
      continue;
    }
    if (!(await isTrustedPrReviewer(author))) {
      continue;
    }
    if (isHaechiActor(author)) {
      triggeredByReviewerBot = true;
    }
    changeRequests.push({
      author,
      reviewId: r.id,
      commitId: r.commit_id ?? '',
      body: (r.body ?? '').slice(0, 8000),
    });
  }

  // Unresolved review threads from trusted reviewers (paginated + GraphQL error checked)
  const reviewThreads: PrReviewThreadSummaryForRepair[] = [];
  let threadAfter: string | null = null;
  for (let page = 0; page < 10; page += 1) {
    const threadsRes = await fetch(GITHUB_GRAPHQL_URL, {
      method: 'POST',
      headers: { ...githubHeaders(params.token), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query: PR_THREADS_QUERY,
        variables: { owner, name, number: params.prNumber, after: threadAfter },
      }),
    });
    if (!threadsRes.ok) {
      throw new Error(`GraphQL PR_THREADS_QUERY HTTP ${threadsRes.status}`);
    }
    const tJson = (await threadsRes.json()) as {
      data?: {
        repository?: {
          pullRequest?: {
            reviewThreads?: {
              pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
              nodes?: Array<{
                id: string;
                isResolved: boolean;
                isOutdated: boolean;
                path: string | null;
                line: number | null;
                comments?: {
                  nodes?: Array<{
                    databaseId?: number;
                    author?: { login?: string | null } | null;
                    body?: string | null;
                  }>;
                };
              }>;
            };
          };
        };
      };
      errors?: Array<{ message?: string }>;
    };
    if (tJson.errors?.length) {
      throw new Error(`GraphQL PR_THREADS_QUERY error: ${tJson.errors.map((e) => e.message).join('; ')}`);
    }
    const threadsConn = tJson.data?.repository?.pullRequest?.reviewThreads;
    for (const node of threadsConn?.nodes ?? []) {
      if (node.isResolved) continue;
      const trustedComments: Array<{ databaseId?: number; author: string; body: string }> = [];
      let hasTrustedReviewer = false;
      for (const c of node.comments?.nodes ?? []) {
        const cAuthor = c.author?.login ?? '';
        const isReviewerTrusted = cAuthor ? await isTrustedPrReviewer(cAuthor) : false;
        if (isReviewerTrusted) {
          hasTrustedReviewer = true;
        }
        if (isReviewerTrusted || isBulgasariActor(cAuthor)) {
          trustedComments.push({
            databaseId: c.databaseId,
            author: cAuthor,
            body: (c.body ?? '').slice(0, 4000),
          });
        }
      }
      if (!hasTrustedReviewer) continue;
      reviewThreads.push({
        id: node.id,
        path: node.path ?? null,
        line: node.line ?? null,
        comments: trustedComments,
      });
    }
    if (!threadsConn?.pageInfo?.hasNextPage || !threadsConn.pageInfo.endCursor) {
      break;
    }
    threadAfter = threadsConn.pageInfo.endCursor;
  }

  const ready = isPrReconciliationMergeReady({
    known,
    state: prStateStr,
    draft: isDraft,
    mergeable,
    mergeState,
    checksPending,
    failedCheckCount: failedChecks.length,
    reviewStatusFailed,
    reviewStatusState,
    expectsHaechiReview,
    changeRequestCount: changeRequests.length,
    reviewThreadCount: reviewThreads.length,
  });

  return {
    prNumber: params.prNumber,
    state: prStateStr,
    draft: isDraft,
    known,
    ready,
    checksPending,
    mergeable,
    mergeState,
    reviewStatusState,
    reviewStatusFailed,
    expectsHaechiReview,
    headSha,
    headBranch: String(prNode!.headRefName ?? ''),
    baseSha: String(prNode!.baseRefOid ?? ''),
    baseBranch: String(prNode!.baseRefName ?? ''),
    defaultBranch: defaultBranchRef?.name ?? 'main',
    defaultSha: defaultBranchRef?.target?.oid ?? '',
    title: String(prNode!.title ?? ''),
    body: String(prNode!.body ?? ''),
    url: String(rest.html_url ?? ''),
    findings: {
      behind: mergeState === 'BEHIND',
      conflicts: mergeable === 'CONFLICTING',
      failedChecks,
      changeRequests,
      reviewThreads,
      triggeredByReviewerBot,
    },
  };
}

export async function assignAndNotifyPrReady(params: {
  repo: string;
  prNumber: number;
  projectOwner: string;
  expectedHeadSha: string;
  token: string;
  expectsHaechiReview?: boolean;
}): Promise<{ notified: boolean; assigned: boolean }> {
  const assignRes = await fetch(
    `${GITHUB_API_BASE}/repos/${params.repo}/issues/${params.prNumber}/assignees`,
    {
      method: 'POST',
      headers: { ...githubHeaders(params.token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ assignees: [params.projectOwner] }),
    },
  );
  if (!assignRes.ok) {
    throw new Error(`Assign owner HTTP ${assignRes.status}`);
  }
  const assignedData = (await assignRes.json()) as { assignees?: Array<{ login?: string }> };
  const okAssigned = (assignedData.assignees ?? []).some((a) =>
    sameLogin(a.login, params.projectOwner),
  );
  if (!okAssigned) {
    throw new Error(`GitHub did not assign configured owner ${params.projectOwner}`);
  }

  // Re-read PR state before mentioning to avoid racing a new head or pending check.
  const fresh = await getFullPrReconciliationState({
    repo: params.repo,
    prNumber: params.prNumber,
    projectOwner: params.projectOwner,
    token: params.token,
    expectsHaechiReview: params.expectsHaechiReview,
  });
  if (!fresh.ready || fresh.headSha !== params.expectedHeadSha || fresh.checksPending) {
    return { notified: false, assigned: true };
  }

  await postIdempotentIssueComment({
    repo: params.repo,
    issueNumber: params.prNumber,
    markerKey: `pr-ready:${params.prNumber}:${params.expectedHeadSha}`,
    body: `@${params.projectOwner} GitHub reports this pull request merge-ready at \`${params.expectedHeadSha}\`. Please review and merge when ready.`,
    token: params.token,
  });
  return { notified: true, assigned: true };
}
