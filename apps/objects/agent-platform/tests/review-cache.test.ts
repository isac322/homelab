import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as git from '../src/gateway/git-exec.js';
import { acquirePrWorktreeSlot, ensureRepoMirrorAndInspect } from '../src/runtime/github.js';
import { discardInterruptedPacks, reviewCache } from '../src/runtime/review-cache.js';

let root: string;
let origin: string;
let cache: string;
let baseSha: string;
const run = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], {
  encoding: 'utf8',
  env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
}).trim();
const token = 'synthetic-review-credential';
function options(headSha: string) {
  return { repo: 'example/project', baseSha, headSha, baseRef: 'main', prNumber: 1, token, workspaceBaseDir: root };
}
async function commit(text: string) {
  await fs.writeFile(path.join(origin, 'file.ts'), text + '\n');
  run(origin, 'add', 'file.ts');
  run(origin, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', text);
  run(origin, 'update-ref', 'refs/pull/1/head', 'HEAD');
  return run(origin, 'rev-parse', 'HEAD');
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'review-cache-test-'));
  origin = path.join(root, 'origin');
  cache = path.join(root, 'cache');
  vi.stubEnv('REVIEW_GIT_CACHE_DIR', cache);
  run(root, 'init', '-q', '-b', 'main', origin);
  run(origin, 'config', 'uploadpack.allowFilter', 'true');
  run(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  await fs.writeFile(path.join(origin, 'unchanged'), 'baseline');
  run(origin, 'add', 'unchanged');
  baseSha = await commit('base');
  run(origin, 'switch', '-qc', 'topic');
  // Use the real Git pack protocol against a local fixture, including lazy blobs.
  const original = git.runHardenedGit;
  vi.spyOn(git, 'runHardenedGit').mockImplementation(params => original({
    ...params, allowFileProtocol: true,
    args: params.args.map(arg => arg === 'https://github.com/example/project.git' ? pathToFileURL(origin).href : arg),
  }));
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

it('shares verified objects across preflight and independent reviews while fetching new commits', async () => {
  const one = await commit('one');
  const initial = await ensureRepoMirrorAndInspect(options(one));
  expect(initial.changedFiles).toEqual(['file.ts']);
  expect(initial.additions).toBe(1);
  const a = await acquirePrWorktreeSlot(options(one));
  expect(run(a.repoRoot, '-c', 'protocol.file.allow=never', 'show', `${baseSha}:file.ts`)).toBe('base');
  expect(run(a.repoRoot, 'rev-parse', 'HEAD')).toBe(one);
  expect(await fs.readFile(path.join(a.repoRoot, 'unchanged'), 'utf8')).toBe('baseline');
  await fs.writeFile(path.join(a.repoRoot, 'unchanged'), 'private edit');
  run(a.repoRoot, 'config', 'review.isolation', 'local');
  const two = await commit('two');
  const next = await ensureRepoMirrorAndInspect({ ...options(two), lastReviewedSha: one });
  expect(next.incrementalScope.available).toBe(true);
  expect(next.incrementalDiffText).toContain('+two');
  const [b, c] = await Promise.all([acquirePrWorktreeSlot(options(two)), acquirePrWorktreeSlot(options(one))]);
  expect(run(b.repoRoot, 'rev-parse', 'HEAD')).toBe(two);
  expect(run(b.repoRoot, 'rev-parse', 'refs/cache/head')).toBe(one);
  expect(run(b.repoRoot, '-c', 'protocol.file.allow=never', 'diff', `${baseSha}...${two}`)).toContain('+two');
  expect(run(b.repoRoot, '-c', 'protocol.file.allow=never', 'show', `${one}:file.ts`)).toBe('one');
  expect(run(c.repoRoot, 'rev-parse', 'HEAD')).toBe(one);
  expect(run(a.repoRoot, 'rev-parse', 'HEAD')).toBe(one);
  expect(await fs.readFile(path.join(b.repoRoot, 'unchanged'), 'utf8')).toBe('baseline');
  expect(run(b.repoRoot, 'config', '--local', '--list')).not.toContain('review.isolation');
  for (const slot of [a, b, c]) await slot.release();
  const names = await fs.readdir(cache);
  expect(names).toHaveLength(1);
  const bytes = await fs.readFile(path.join(cache, names[0]!));
  expect(bytes.includes(token)).toBe(false);
  expect(bytes.includes(Buffer.from(`x-access-token:${token}`).toString('base64'))).toBe(false);
  expect(reviewCache('example/other', baseSha, one)?.key).not.toBe(reviewCache('example/project', baseSha, one)?.key);
  expect(() => reviewCache('../escape', baseSha, one)).toThrow();
});

it('recovers interrupted publications and removes only the oldest unused packs at capacity', async () => {
  const head = await commit('latest');
  await fs.mkdir(cache);
  const interrupted = await fs.mkdtemp(path.join(cache, '.writing-'));
  const unrelated = await fs.mkdtemp(path.join(cache, 'other-'));
  await discardInterruptedPacks();
  expect(await fs.readdir(cache)).toEqual([path.basename(unrelated)]);
  await expect(fs.stat(interrupted)).rejects.toMatchObject({ code: 'ENOENT' });

  const old = path.join(cache, reviewCache('example/old', baseSha, head)!.file);
  const recent = path.join(cache, reviewCache('example/recent', baseSha, head)!.file);
  await fs.writeFile(old, Buffer.alloc(4096));
  await fs.utimes(old, new Date(0), new Date(0));
  await fs.writeFile(recent, Buffer.alloc(4096));
  const volume = await fs.statfs(cache);
  vi.spyOn(fs, 'statfs').mockResolvedValue({ ...volume, blocks: 2, bsize: 4096 });
  const slot = await acquirePrWorktreeSlot(options(head));
  await slot.release();
  await expect(fs.stat(old)).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await fs.stat(recent)).size).toBe(4096);
  expect((await fs.stat(unrelated)).isDirectory()).toBe(true);
});

it('publishes and reuses packs on a separate cache filesystem', async () => {
  const mount = process.platform === 'linux' ? '/dev/shm' : root;
  const volume = await fs.mkdtemp(path.join(mount, 'review-volume-'));
  vi.stubEnv('REVIEW_GIT_CACHE_DIR', volume);
  try {
    const head = await commit('cross-device');
    const cold = await acquirePrWorktreeSlot(options(head));
    await cold.release();
    const warm = await acquirePrWorktreeSlot(options(head));
    try {
      expect(run(warm.repoRoot, 'rev-parse', 'refs/cache/head')).toBe(head);
      expect(run(warm.repoRoot, 'show', 'HEAD:file.ts')).toBe('cross-device');
    } finally {
      await warm.release();
    }
  } finally {
    await fs.rm(volume, { recursive: true, force: true });
  }
});

it('rejects damaged packs and symlinks without trusting or modifying their target', async () => {
  const head = await commit('review');
  const file = path.join(cache, reviewCache('example/project', baseSha, head)!.file);
  await fs.mkdir(cache);
  await fs.writeFile(file, 'broken pack');
  const first = await acquirePrWorktreeSlot(options(head));
  expect(run(first.repoRoot, 'rev-parse', 'HEAD')).toBe(head);
  await first.release();
  expect((await fs.readFile(file)).subarray(0, 4).toString()).toBe('PACK');
  await fs.unlink(file);
  const target = path.join(origin, 'unchanged');
  await fs.symlink(target, file);
  const second = await acquirePrWorktreeSlot(options(head));
  expect(await fs.readFile(target, 'utf8')).toBe('baseline');
  expect((await fs.lstat(file)).isFile()).toBe(true);
  await second.release();
});
