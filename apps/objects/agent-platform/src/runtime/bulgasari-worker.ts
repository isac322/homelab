import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { ApplicationFailure, Context } from '@temporalio/activity';
import { NativeConnection, Worker } from '@temporalio/worker';
import type { BulgasariBuilderActivities } from '../activities/index.js';
import {
  MAX_VISUAL_ARTIFACTS,
  MAX_VISUAL_ARTIFACT_BYTES,
  MAX_VISUAL_MANIFEST_BYTES,
  VISUAL_MEDIA_TYPES,
  type VisualMediaType,
  isProviderTransientError,
  validateRelativeConfinedPath,
} from '../bulgasari/contracts.js';
import { loadAllRepoProfiles, resolveBulgasariRepoProfile } from '../config/profiles.js';
import { runBulgasariCodexTask } from '../harness/codex-runner.js';
import { readTokenFromFile } from './github.js';
import { verifyVisualMagicHeader } from './github-bulgasari.js';
import { uploadFileViaPresignedUrl } from './s3.js';

const execFileAsync = promisify(execFile);
const SHA_RE = /^[0-9a-f]{40}$/i;
const SAFE_VISUAL_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

let activeCodingActivities = 0;
let activeJanitorLeaseUntil = 0;
const builderRepoLocks = new Map<string, Promise<void>>();

async function withBuilderRepoLock<T>(repo: string, fn: () => Promise<T>): Promise<T> {
  const prev = builderRepoLocks.get(repo) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => current, () => current);
  builderRepoLocks.set(repo, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (builderRepoLocks.get(repo) === chained) {
      builderRepoLocks.delete(repo);
    }
  }
}

export function buildJanitorPruneRequest(nowSec = Math.floor(Date.now() / 1000)): {
  requested_at: number;
  lease_until: number;
} {
  return {
    requested_at: nowSec,
    lease_until: nowSec + 1200,
  };
}

/** True when workflow explicitly flagged a lost turn or Temporal is retrying the activity. */
export function isLostTurnRetry(inputFlag: boolean | undefined, attempt: number): boolean {
  return Boolean(inputFlag) || attempt > 1;
}

async function connectWithRetry(address: string): Promise<NativeConnection> {
  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      return await NativeConnection.connect({ address });
    } catch (err) {
      if (attempt >= 30) throw err;
      await new Promise((r) => setTimeout(r, Math.min(5000, attempt * 1000)));
    }
  }
}

function repoSlugToParts(repo: string): { owner: string; name: string; safeSlug: string } {
  const [owner, name] = repo.split('/', 2);
  if (!owner || !name) throw new Error(`Invalid repository slug "${repo}"`);
  return { owner, name, safeSlug: `${owner}__${name}` };
}

export function issueWorktreePaths(params: {
  checkoutsDir: string;
  repo: string;
  issueNumber: number;
}): {
  mirrorDir: string;
  worktreesParent: string;
  worktreePath: string;
  codexHomeDir: string;
  scratchDir: string;
} {
  const { owner, name, safeSlug } = repoSlugToParts(params.repo);
  const mirrorDir = path.join(params.checkoutsDir, owner, `${name}.git`);
  const worktreesParent = path.join(params.checkoutsDir, owner, `${name}-worktrees`);
  const wtName = `issue-${params.issueNumber}`;
  const worktreePath = path.join(worktreesParent, wtName);
  const homeRoot = path.dirname(params.checkoutsDir);
  const codexHomeDir = path.join(homeRoot, '.codex-issues', `${safeSlug}__${wtName}`);
  const scratchDir = path.join('/tmp/issue-agent', `${safeSlug}__${wtName}`);
  return { mirrorDir, worktreesParent, worktreePath, codexHomeDir, scratchDir };
}

async function runGitAuth(
  args: string[],
  opts: { cwd?: string; token?: string; timeoutMs?: number },
): Promise<{ stdout: string; stderr: string }> {
  const fullArgs = [...args];
  if (opts.token) {
    const basic = Buffer.from(`x-access-token:${opts.token}`, 'utf8').toString('base64');
    fullArgs.unshift('-c', `http.https://github.com/.extraheader=Authorization: Basic ${basic}`);
  }
  const res = await execFileAsync('git', fullArgs, {
    cwd: opts.cwd,
    timeout: opts.timeoutMs ?? 120_000,
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: 'false',
    },
  });
  return { stdout: res.stdout, stderr: res.stderr };
}

async function ensurePersistentIssueWorktree(params: {
  checkoutsDir: string;
  repo: string;
  issueNumber: number;
  branchName: string;
  defaultBranch: string;
  mode: string;
  token: string;
}): Promise<{ worktreePath: string; mirrorDir: string; scratchDir: string; codexHomeDir: string }> {
  const paths = issueWorktreePaths({
    checkoutsDir: params.checkoutsDir,
    repo: params.repo,
    issueNumber: params.issueNumber,
  });

  await fs.mkdir(path.dirname(paths.mirrorDir), { recursive: true });
  await fs.mkdir(paths.worktreesParent, { recursive: true });
  await fs.mkdir(paths.scratchDir, { recursive: true });

  await withBuilderRepoLock(params.repo, async () => {
    const remoteUrl = `https://github.com/${params.repo}.git`;
    let mirrorReady = false;
    try {
      await fs.access(path.join(paths.mirrorDir, 'HEAD'));
      await runGitAuth(['--git-dir', paths.mirrorDir, 'remote', 'get-url', 'origin'], {});
      mirrorReady = true;
    } catch {
      mirrorReady = false;
    }
    if (!mirrorReady) {
      await fs.rm(paths.mirrorDir, { recursive: true, force: true });
      await runGitAuth(['init', '--bare', paths.mirrorDir], {});
      await runGitAuth(['--git-dir', paths.mirrorDir, 'remote', 'add', 'origin', remoteUrl], {});
    }

    await runGitAuth(
      ['--git-dir', paths.mirrorDir, 'fetch', '--prune', 'origin', '+refs/heads/*:refs/remotes/origin/*'],
      { token: params.token, timeoutMs: 180_000 },
    );

    let worktreeExists = false;
    try {
      await fs.access(path.join(paths.worktreePath, '.git'));
      await runGitAuth(['rev-parse', '--is-inside-work-tree'], { cwd: paths.worktreePath });
      worktreeExists = true;
    } catch {
      worktreeExists = false;
    }

    if (worktreeExists) {
      try {
        const remoteBranchRes = await runGitAuth(
          ['--git-dir', paths.mirrorDir, 'rev-parse', '--verify', `refs/remotes/origin/${params.branchName}`],
          {},
        ).catch(() => null);
        const remoteBranchTip = remoteBranchRes?.stdout.trim() || null;
        if (remoteBranchTip && SHA_RE.test(remoteBranchTip)) {
          const localHeadTip = (
            await runGitAuth(['rev-parse', '--verify', 'HEAD'], { cwd: paths.worktreePath })
          ).stdout.trim();
          if (localHeadTip !== remoteBranchTip) {
            const remoteIsAncestor = await runGitAuth(
              ['merge-base', '--is-ancestor', remoteBranchTip, localHeadTip],
              { cwd: paths.worktreePath },
            )
              .then(() => true)
              .catch(() => false);
            if (!remoteIsAncestor) {
              // Human pushed commit(s) to the PR branch on GitHub; sync local worktree to origin tip.
              await runGitAuth(['checkout', '-B', params.branchName, remoteBranchTip], {
                cwd: paths.worktreePath,
              });
              await runGitAuth(['clean', '-fd', '-e', '.codegraph'], { cwd: paths.worktreePath });
            }
          }
        }
        if (params.mode === 'triage') {
          // Keep triage clean on latest default branch if branch has no unique commits
          const countRes = await runGitAuth(
            ['rev-list', '--count', `origin/${params.defaultBranch}..HEAD`],
            { cwd: paths.worktreePath },
          ).catch(() => ({ stdout: '0', stderr: '' }));
          if (Number.parseInt(countRes.stdout.trim(), 10) === 0) {
            await runGitAuth(['checkout', '-B', params.branchName, `origin/${params.defaultBranch}`], {
              cwd: paths.worktreePath,
            });
          }
        }
      } catch {
        worktreeExists = false;
      }
    }

    if (!worktreeExists) {
      await fs.rm(paths.worktreePath, { recursive: true, force: true });
      await runGitAuth(['--git-dir', paths.mirrorDir, 'worktree', 'prune'], {});

      // Check if branch exists on origin or locally; prefer remote origin/<branchName>
      let startPoint = `origin/${params.defaultBranch}`;
      try {
        await runGitAuth(
          ['--git-dir', paths.mirrorDir, 'rev-parse', '--verify', `refs/remotes/origin/${params.branchName}`],
          {},
        );
        startPoint = `origin/${params.branchName}`;
      } catch {
        try {
          await runGitAuth(
            ['--git-dir', paths.mirrorDir, 'rev-parse', '--verify', `refs/heads/${params.branchName}`],
            {},
          );
          startPoint = params.branchName;
        } catch {
          startPoint = `origin/${params.defaultBranch}`;
        }
      }

      await runGitAuth(
        [
          '--git-dir',
          paths.mirrorDir,
          'worktree',
          'add',
          '-B',
          params.branchName,
          paths.worktreePath,
          startPoint,
        ],
        {},
      );
    }
  });

  // Sync CodeGraph index best-effort (init if absent, matching haechi-worker)
  try {
    await execFileAsync('codegraph', ['unlock', paths.worktreePath], {
      cwd: paths.worktreePath,
      timeout: 15_000,
    }).catch(() => undefined);
    let hasIndex = false;
    try {
      await fs.access(path.join(paths.worktreePath, '.codegraph'));
      hasIndex = true;
    } catch {
      hasIndex = false;
    }
    if (hasIndex) {
      try {
        await execFileAsync('codegraph', ['sync', '-q', paths.worktreePath], {
          cwd: paths.worktreePath,
          timeout: 90_000,
        });
        hasIndex = true;
      } catch {
        await execFileAsync('codegraph', ['uninit', '-f', paths.worktreePath], {
          cwd: paths.worktreePath,
          timeout: 30_000,
        }).catch(() => undefined);
        hasIndex = false;
      }
    }
    if (!hasIndex) {
      await execFileAsync('codegraph', ['init', '--yes', '--local-only', paths.worktreePath], {
        cwd: paths.worktreePath,
        timeout: 120_000,
      });
    }
  } catch {
    // CodeGraph indexing is best-effort
  }

  return {
    worktreePath: paths.worktreePath,
    mirrorDir: paths.mirrorDir,
    scratchDir: paths.scratchDir,
    codexHomeDir: paths.codexHomeDir,
  };
}

async function cleanupContainersReferencingPath(targetPath: string): Promise<void> {
  try {
    const { stdout } = await execFileAsync('docker', ['ps', '-q'], { timeout: 10_000 });
    const ids = stdout.trim().split(/\s+/).filter(Boolean);
    if (ids.length === 0) return;
    const { stdout: inspectOut } = await execFileAsync(
      'docker',
      ['inspect', '--format', '{{.Id}} {{json .Mounts}}', ...ids],
      { timeout: 10_000 },
    );
    const matches: string[] = [];
    for (const line of inspectOut.split('\n')) {
      if (line.includes(targetPath)) {
        const id = line.split(' ', 1)[0];
        if (id) matches.push(id);
      }
    }
    if (matches.length > 0) {
      await execFileAsync('docker', ['rm', '-f', ...matches], { timeout: 20_000 }).catch(() => undefined);
    }
  } catch {
    // Best-effort cleanup on cancellation
  }
}

async function readAndValidateVisualManifest(params: {
  worktreePath: string;
  manifestPath: string;
  baseSha: string;
  headSha: string;
}): Promise<
  Array<{
    id: string;
    role: 'before' | 'after' | 'control';
    relpath: string;
    sha256: string;
    bytes: number;
    media_type: VisualMediaType;
    source_sha: string;
    caption: string;
    resolvedPath: string;
  }>
> {
  const rel = validateRelativeConfinedPath(params.manifestPath);
  if (!rel) return [];
  const realRoot = await fs.realpath(params.worktreePath);
  const rawManifest = path.join(realRoot, rel);
  const rawManifestLst = await fs.lstat(rawManifest);
  if (!rawManifestLst.isFile() || rawManifestLst.isSymbolicLink() || rawManifestLst.size > MAX_VISUAL_MANIFEST_BYTES) {
    throw new Error('visual_evidence_manifest is missing, symlink, or exceeds 256KiB');
  }
  const fullManifest = await fs.realpath(rawManifest);
  if (fullManifest !== rawManifest && !fullManifest.startsWith(`${realRoot}${path.sep}`)) {
    throw new Error('visual_evidence_manifest resolves outside worktree');
  }
  const parsed = JSON.parse(await fs.readFile(fullManifest, 'utf8')) as unknown;
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > MAX_VISUAL_ARTIFACTS) {
    throw new Error('visual_evidence_manifest must be non-empty JSON list (1..20)');
  }

  const seenIds = new Set<string>();
  const seenPaths = new Set<string>();
  const results: Array<{
    id: string;
    role: 'before' | 'after' | 'control';
    relpath: string;
    sha256: string;
    bytes: number;
    media_type: VisualMediaType;
    source_sha: string;
    caption: string;
    resolvedPath: string;
  }> = [];

  for (const item of parsed) {
    if (!item || typeof item !== 'object') throw new Error('Invalid visual manifest entry');
    const rec = item as Record<string, unknown>;
    const id = rec.id;
    const role = rec.role;
    const relpath = validateRelativeConfinedPath(typeof rec.relpath === 'string' ? rec.relpath : null);
    const sha256 = rec.sha256;
    const bytes = rec.bytes;
    const mediaType = rec.media_type;
    const sourceSha = rec.source_sha;
    const caption = rec.caption;

    if (typeof id !== 'string' || !SAFE_VISUAL_ID_RE.test(id) || seenIds.has(id)) {
      throw new Error(`Invalid or duplicate visual artifact id: ${String(id)}`);
    }
    if (role !== 'before' && role !== 'after' && role !== 'control') {
      throw new Error(`Invalid visual artifact role for ${id}`);
    }
    if (!relpath) throw new Error(`Invalid relpath for ${id}`);
    if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) {
      throw new Error(`Invalid sha256 for ${id}`);
    }
    if (typeof sourceSha !== 'string' || !SHA_RE.test(sourceSha)) {
      throw new Error(`Invalid source_sha for ${id}`);
    }
    if (typeof bytes !== 'number' || !Number.isInteger(bytes) || bytes <= 0 || bytes > MAX_VISUAL_ARTIFACT_BYTES) {
      throw new Error(`Invalid bytes for ${id}`);
    }
    if (typeof mediaType !== 'string' || !VISUAL_MEDIA_TYPES.includes(mediaType as VisualMediaType)) {
      throw new Error(`Invalid media_type for ${id}`);
    }
    if (typeof caption !== 'string' || !caption.trim() || caption.length > 500) {
      throw new Error(`Invalid caption for ${id}`);
    }

    // Verify source_sha is headSha, baseSha, or ancestor of headSha.
    if (sourceSha !== params.headSha && sourceSha !== params.baseSha) {
      const anc = await execFileAsync(
        'git',
        ['merge-base', '--is-ancestor', sourceSha, params.headSha],
        { cwd: params.worktreePath },
      ).catch(() => ({ stdout: '', stderr: 'not-ancestor' }));
      if (anc.stderr === 'not-ancestor') {
        throw new Error(`Visual artifact ${id} source_sha ${sourceSha} is not an ancestor of ${params.headSha}`);
      }
    }

    const rawArtifact = path.join(realRoot, relpath);
    const rawAst = await fs.lstat(rawArtifact);
    if (!rawAst.isFile() || rawAst.isSymbolicLink() || rawAst.size !== bytes) {
      throw new Error(`Visual artifact ${id} missing, symlink, or byte size mismatch`);
    }
    const absArtifact = await fs.realpath(rawArtifact);
    if (!absArtifact.startsWith(`${realRoot}${path.sep}`)) {
      throw new Error(`Visual artifact ${id} resolves outside worktree`);
    }
    if (seenPaths.has(absArtifact)) throw new Error(`Duplicate visual artifact path ${relpath}`);
    if (!(await verifyVisualMagicHeader(mediaType as VisualMediaType, absArtifact))) {
      throw new Error(`Visual artifact ${id} magic bytes mismatch for ${mediaType}`);
    }
    const buf = await fs.readFile(absArtifact);
    const actualHash = crypto.createHash('sha256').update(buf).digest('hex');
    if (actualHash !== sha256) {
      throw new Error(`Visual artifact ${id} sha256 mismatch (expected ${sha256}, got ${actualHash})`);
    }

    seenIds.add(id);
    seenPaths.add(absArtifact);
    results.push({
      id,
      role,
      relpath,
      sha256,
      bytes,
      media_type: mediaType as VisualMediaType,
      source_sha: sourceSha,
      caption: caption.trim(),
      resolvedPath: absArtifact,
    });
  }

  return results;
}

export function createBulgasariBuilderActivities(options: {
  profilesDir: string;
  checkoutsDir: string;
  githubTokenFile?: string;
}): BulgasariBuilderActivities {
  return {
    async runBulgasariCodingActivity(input) {
      const ctx = Context.current();
      const janitorDir = path.join(options.checkoutsDir, '.issue-agent-janitor');
      const janitorStatusFile = path.join(janitorDir, 'status');
      const janitorPruneRequestFile = path.join(janitorDir, 'prune-request');
      const observedLease = activeJanitorLeaseUntil;
      while (observedLease > Math.floor(Date.now() / 1000) && activeJanitorLeaseUntil === observedLease) {
        if (ctx.cancellationSignal.aborted) {
          throw new Error('Cancelled while waiting for dockerd-janitor lease');
        }
        ctx.heartbeat({ stage: 'waiting-docker-janitor', mode: input.mode, issueNumber: input.issueNumber });
        try {
          const st = JSON.parse(await fs.readFile(janitorStatusFile, 'utf8')) as {
            last_prune_lease?: number | null;
            checked_at?: number | null;
          };
          if (st.last_prune_lease === observedLease) {
            break;
          }
          const requestExists = await fs
            .access(janitorPruneRequestFile)
            .then(() => true)
            .catch(() => false);
          if (!requestExists && (st.checked_at ?? 0) >= observedLease - 1200 + 5) {
            break;
          }
        } catch {
          // status unreadable yet; keep waiting up to lease_until
        }
        await new Promise((r) => setTimeout(r, 2000));
      }
      if (activeJanitorLeaseUntil === observedLease) {
        activeJanitorLeaseUntil = 0;
      }

      activeCodingActivities += 1;
      const hbTimer = setInterval(() => {
        if (!ctx.cancellationSignal.aborted) {
          ctx.heartbeat({ stage: 'running', mode: input.mode, issueNumber: input.issueNumber });
        }
      }, 25_000);

      let activeWorktreePath = '';
      const onAbort = () => {
        if (activeWorktreePath) {
          void cleanupContainersReferencingPath(activeWorktreePath);
        }
      };
      ctx.cancellationSignal.addEventListener('abort', onAbort, { once: true });

      try {
        ctx.heartbeat({ stage: 'preparing-worktree', mode: input.mode, issueNumber: input.issueNumber });
        const profiles = await loadAllRepoProfiles(options.profilesDir);
        const profile = resolveBulgasariRepoProfile(input.repo, profiles);
        const token = await readTokenFromFile(options.githubTokenFile);
        const branchName = input.branchName || `bulgasaribot/issue-${input.issueNumber}`;

        const ws = await ensurePersistentIssueWorktree({
          checkoutsDir: options.checkoutsDir,
          repo: input.repo,
          issueNumber: input.issueNumber,
          branchName,
          defaultBranch: input.defaultBranch,
          mode: input.mode,
          token,
        });
        activeWorktreePath = ws.worktreePath;

        const ghConfigDir =
          process.env.GH_CONFIG_DIR ??
          (options.githubTokenFile ? path.dirname(options.githubTokenFile) : undefined);

        const result = await runBulgasariCodexTask({
          runId: input.runId,
          repo: input.repo,
          issueNumber: input.issueNumber,
          prNumber: input.prNumber,
          branchName,
          defaultBranch: input.defaultBranch,
          mode: input.mode,
          title: input.title,
          body: input.body,
          actor: input.actor,
          actorTrusted: input.actorTrusted,
          profile,
          repoRoot: ws.worktreePath,
          persistentCodexHome: ws.codexHomeDir,
          resumeThreadId: input.resumeThreadId,
          priorTurnCount: input.priorTurnCount,
          priorLastTurnAtMs: input.priorLastTurnAtMs,
          priorLastInputTokens: input.priorLastInputTokens,
          priorSummaryHandoff: input.priorSummaryHandoff,
          implementationBrief: input.implementationBrief,
          prFindings: input.prFindings,
          manualSignal: input.manualSignal,
          deadlineUtcIso: input.deadlineUtcIso,
          lostTurnRetry: isLostTurnRetry(input.lostTurnRetry, ctx.info.attempt),
          homeDir: process.env.HOME ?? path.dirname(options.checkoutsDir),
          ghConfigDir,
          signal: ctx.cancellationSignal,
          onProgress: (eventType) => {
            if (!ctx.cancellationSignal.aborted) {
              ctx.heartbeat({ stage: 'codex', mode: input.mode, eventType });
            }
          },
        });

        // Best-effort turn JSONL log upload via presigned PUT (keeps Temporal history clean)
        if (input.logPutUrl && result.eventLogs.length > 0) {
          const tmpLog = path.join(ws.scratchDir, `${input.runId}.jsonl`);
          await fs.writeFile(tmpLog, `${result.eventLogs.join('\n')}\n`, 'utf8');
          await uploadFileViaPresignedUrl({
            presignedUrl: input.logPutUrl,
            filePath: tmpLog,
            contentType: 'application/x-ndjson',
          }).catch(() => undefined);
        }

        return {
          mode: result.mode,
          triageResult: result.triageResult,
          implementResult: result.implementResult,
          codexThreadId: result.codexThreadId,
          turnCount: result.turnCount,
          inputTokens: result.inputTokens,
          cachedInputTokens: result.cachedInputTokens,
          outputTokens: result.outputTokens,
          resumed: result.resumed,
          logS3Key: input.logS3Key,
        };
      } catch (err) {
        const msg = (err as Error).message ?? String(err);
        if (
          !ctx.cancellationSignal.aborted &&
          !isProviderTransientError(msg) &&
          /validation|content_filter|context_length_exceeded|\b(?:http|status)\s*(?:code\s*)?(?:401|403)\b|\b401\s+unauthorized\b|\b403\s+forbidden\b/i.test(
            msg,
          )
        ) {
          throw ApplicationFailure.nonRetryable(msg, 'BulgasariNonRetryableError');
        }
        throw err;
      } finally {
        ctx.cancellationSignal.removeEventListener('abort', onAbort);
        clearInterval(hbTimer);
        activeCodingActivities = Math.max(0, activeCodingActivities - 1);
      }
    },

    async packageAndUploadWorkspaceActivity(input) {
      const paths = issueWorktreePaths({
        checkoutsDir: options.checkoutsDir,
        repo: input.repo,
        issueNumber: input.issueNumber,
      });
      const symRes = await runGitAuth(['symbolic-ref', '--short', 'HEAD'], {
        cwd: paths.worktreePath,
      }).catch(() => ({ stdout: '', stderr: '' }));
      const attachedBranch = symRes.stdout.trim();
      if (attachedBranch !== input.branchName) {
        throw new Error(
          `Worktree HEAD is "${attachedBranch || 'detached'}", expected branch "${input.branchName}"`,
        );
      }
      const headRes = await runGitAuth(['rev-parse', '--verify', 'HEAD'], { cwd: paths.worktreePath });
      const headSha = headRes.stdout.trim();
      const baseRes = await runGitAuth(['merge-base', `origin/${input.defaultBranch}`, 'HEAD'], {
        cwd: paths.worktreePath,
      });
      const baseSha = baseRes.stdout.trim();
      const remoteRes = await runGitAuth(
        ['rev-parse', '--verify', `refs/remotes/origin/${input.branchName}`],
        { cwd: paths.worktreePath },
      ).catch(() => ({ stdout: '', stderr: '' }));
      const remoteHeadSha = SHA_RE.test(remoteRes.stdout.trim()) ? remoteRes.stdout.trim() : null;

      // Guard against empty diff / no new commits relative to default branch
      const aheadCountRes = await runGitAuth(
        ['rev-list', '--count', `${baseSha}..${headSha}`],
        { cwd: paths.worktreePath },
      );
      const aheadCount = Number.parseInt(aheadCountRes.stdout.trim(), 10);

      let bundleInfo: { bytes: number; sha256: string } | null = null;
      if (aheadCount > 0 && headSha !== remoteHeadSha) {
        if (remoteHeadSha) {
          await runGitAuth(['merge-base', '--is-ancestor', remoteHeadSha, headSha], {
            cwd: paths.worktreePath,
          }).catch(() => {
            throw new Error(
              `Local HEAD ${headSha} does not include remote commit ${remoteHeadSha} on ${input.branchName}; refusing non-fast-forward handoff`,
            );
          });
        }
        const bundleRange = remoteHeadSha
          ? `${remoteHeadSha}..refs/heads/${input.branchName}`
          : `${baseSha}..refs/heads/${input.branchName}`;
        await fs.mkdir(paths.scratchDir, { recursive: true });
        const tmpBundle = path.join(paths.scratchDir, `handoff-${headSha.slice(0, 12)}.bundle`);
        try {
          await runGitAuth(['bundle', 'create', tmpBundle, `^${baseSha}`, `refs/heads/${input.branchName}`], {
            cwd: paths.worktreePath,
            timeoutMs: 120_000,
          }).catch(async () => {
            await runGitAuth(['bundle', 'create', tmpBundle, bundleRange], {
              cwd: paths.worktreePath,
              timeoutMs: 120_000,
            });
          });
          bundleInfo = await uploadFileViaPresignedUrl({
            presignedUrl: input.bundlePutUrl,
            filePath: tmpBundle,
            contentType: 'application/octet-stream',
          });
        } finally {
          await fs.rm(tmpBundle, { force: true }).catch(() => undefined);
        }
      }

      const visualArtifacts = [];
      if (input.manifestPath) {
        const validated = await readAndValidateVisualManifest({
          worktreePath: paths.worktreePath,
          manifestPath: input.manifestPath,
          baseSha,
          headSha,
        });
        if (validated.length > input.visualPutTickets.length) {
          throw new Error(
            `Not enough presigned upload tickets (${input.visualPutTickets.length}) for ${validated.length} visual artifacts`,
          );
        }
        for (let i = 0; i < validated.length; i += 1) {
          const item = validated[i]!;
          const ticket = input.visualPutTickets[i]!;
          await uploadFileViaPresignedUrl({
            presignedUrl: ticket.putUrl,
            filePath: item.resolvedPath,
            contentType: 'application/octet-stream',
          });
          visualArtifacts.push({
            id: item.id,
            role: item.role,
            relpath: item.relpath,
            sha256: item.sha256,
            bytes: item.bytes,
            media_type: item.media_type,
            source_sha: item.source_sha,
            caption: item.caption,
            s3Key: ticket.s3Key,
          });
        }
      }

      return {
        hasChanges: aheadCount > 0 && headSha !== remoteHeadSha,
        branchName: input.branchName,
        baseSha,
        headSha,
        remoteHeadSha,
        ...(bundleInfo
          ? {
              bundleS3Key: input.bundleS3Key,
              bundleSha256: bundleInfo.sha256,
              bundleBytes: bundleInfo.bytes,
            }
          : {}),
        visualArtifacts,
      };
    },

    async cleanupIssueWorkspaceActivity(input) {
      const paths = issueWorktreePaths({
        checkoutsDir: options.checkoutsDir,
        repo: input.repo,
        issueNumber: input.issueNumber,
      });
      await cleanupContainersReferencingPath(paths.worktreePath);

      let removedWorktree = false;
      try {
        await withBuilderRepoLock(input.repo, async () => {
          await runGitAuth(
            ['--git-dir', paths.mirrorDir, 'worktree', 'remove', '--force', paths.worktreePath],
            {},
          ).catch(() => undefined);
          await fs.rm(paths.worktreePath, { recursive: true, force: true });
          await runGitAuth(['--git-dir', paths.mirrorDir, 'worktree', 'prune'], {}).catch(() => undefined);
          await runGitAuth(['--git-dir', paths.mirrorDir, 'branch', '-D', input.branchName], {}).catch(
            () => undefined,
          );
        });
        removedWorktree = true;
      } catch {
        removedWorktree = false;
      }

      let removedCodexHome = false;
      try {
        await fs.rm(paths.codexHomeDir, { recursive: true, force: true });
        removedCodexHome = true;
      } catch {
        removedCodexHome = false;
      }
      await fs.rm(paths.scratchDir, { recursive: true, force: true }).catch(() => undefined);

      return { removedWorktree, removedCodexHome };
    },

    async runBuilderMaintenanceActivity() {
      let prunedCaches = false;
      let requestedDockerJanitor = false;

      // Clean stale tmp caches older than 14 days
      const homeRoot = path.dirname(options.checkoutsDir);
      const staleCacheDirs = [
        path.join(homeRoot, '.cache/go-build'),
        path.join(homeRoot, '.cache/golangci-lint'),
        path.join(homeRoot, '.cache/ms-playwright'),
        path.join(homeRoot, '.npm/_cacache'),
        path.join(homeRoot, '.bun/install/cache'),
      ];
      const cutoffMs = Date.now() - 14 * 24 * 3600_000;
      for (const dir of staleCacheDirs) {
        try {
          const st = await fs.stat(dir);
          if (st.mtimeMs < cutoffMs) {
            await fs.rm(dir, { recursive: true, force: true });
            prunedCaches = true;
          }
        } catch {
          // ignore missing cache dir
        }
      }

      // Check dockerd-janitor status and issue maintenance lease when idle & >=70%
      const janitorDir = path.join(options.checkoutsDir, '.issue-agent-janitor');
      const statusFile = path.join(janitorDir, 'status');
      try {
        const statusRaw = await fs.readFile(statusFile, 'utf8');
        const statusObj = JSON.parse(statusRaw) as {
          checked_at?: number;
          docker_used_pct?: number;
        };
        const ageSec = Date.now() / 1000 - (statusObj.checked_at ?? 0);
        if (
          activeCodingActivities === 0 &&
          ageSec < 900 &&
          (statusObj.docker_used_pct ?? 0) > 70
        ) {
          const req = buildJanitorPruneRequest();
          const tmpReqFile = path.join(janitorDir, `prune-request.tmp.${process.pid}.${Date.now()}`);
          await fs.writeFile(tmpReqFile, JSON.stringify(req), 'utf8');
          await fs.rename(tmpReqFile, path.join(janitorDir, 'prune-request'));
          activeJanitorLeaseUntil = req.lease_until;
          requestedDockerJanitor = true;
        }
      } catch {
        // janitor status optional on cold start
      }

      return { prunedCaches, requestedDockerJanitor };
    },
  };
}

export async function startBulgasariWorkerFromEnv(): Promise<void> {
  if (!process.env.MODEL_BASE_URL?.trim()) {
    throw new Error('MODEL_BASE_URL is required for bulgasari-worker');
  }
  if (!process.env.MODEL_API_KEY?.trim()) {
    throw new Error('MODEL_API_KEY is required for bulgasari-worker');
  }

  const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const profilesDir = process.env.PROFILES_DIR ?? path.join(pkgRoot, 'profiles');
  const checkoutsDir = process.env.ISSUE_AGENT_CHECKOUTS ?? '/home/agent/checkouts';
  const temporalAddress = process.env.TEMPORAL_ADDRESS ?? 'temporal.agent-control.svc:7233';
  const namespace = process.env.TEMPORAL_NAMESPACE ?? 'default';
  const taskQueue = process.env.BUILDER_TASK_QUEUE ?? 'bulgasari-builder';
  const healthPort = Number.parseInt(process.env.HEALTH_PORT ?? '8082', 10);
  const maxConcurrentActivities = Number.parseInt(process.env.MAX_CONCURRENT_ACTIVITIES ?? '2', 10);

  const connection = await connectWithRetry(temporalAddress);
  const activities = createBulgasariBuilderActivities({
    profilesDir,
    checkoutsDir,
    githubTokenFile: process.env.GITHUB_TOKEN_FILE,
  });

  const worker = await Worker.create({
    connection,
    namespace,
    taskQueue,
    activities,
    maxConcurrentActivityTaskExecutions: maxConcurrentActivities,
  });

  const healthServer = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'ok',
          role: 'bulgasari-worker',
          taskQueue,
          activeCodingActivities,
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => healthServer.listen(healthPort, '0.0.0.0', resolve));

  console.log(
    `[bulgasari-worker] polling queue="${taskQueue}" ns="${namespace}" at ${temporalAddress} (concurrency=${maxConcurrentActivities})`,
  );
  await worker.run();
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  startBulgasariWorkerFromEnv().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
