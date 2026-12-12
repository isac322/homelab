import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { runHardenedGitChecked, withRepoLock } from '../gateway/git-exec.js';

// Cache only pack bytes. Never load Git configuration, indexes, hooks, or
// alternates from a previous review. Each consumer owns its own object store.
const snapshot = /^([0-9a-f]{64})-([0-9a-f]{40})-([0-9a-f]{40})\.pack$/;
const maxPackBytes = 512 * 1024 * 1024;

// The singleton worker starts before any activities can publish. A previous
// process may have been killed between pack creation and atomic rename.
export async function discardInterruptedPacks(): Promise<void> {
  const root = process.env.REVIEW_GIT_CACHE_DIR;
  if (!root) return;
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isDirectory() && /^[.]writing-[A-Za-z0-9]{6}$/.test(entry.name)) {
      await fs.rm(path.join(root, entry.name), { recursive: true, force: true })
        .catch(() => console.warn('[review-cache] could not remove interrupted pack'));
    }
  }
}

export interface ReviewCache {
  root: string;
  key: string;
  file: string;
}

export function reviewCache(repo: string, base: string | undefined, head: string): ReviewCache | undefined {
  const root = process.env.REVIEW_GIT_CACHE_DIR;
  if (!root || !base) return undefined;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || repo.split('/').some(part => part === '.' || part === '..')) {
    throw new Error('Invalid review repository');
  }
  const key = createHash('sha256').update(repo.toLowerCase()).digest('hex');
  const file = `${key}-${base}-${head}.pack`;
  if (!snapshot.test(file)) throw new Error('Expected full Git commit IDs for review');
  return { root, key, file };
}

export async function restoreReviewPack(cache: ReviewCache, gitDir: string, signal?: AbortSignal): Promise<string | undefined> {
  const { root, key } = cache;
  try {
    const names = await fs.readdir(root);
    const name = names.includes(cache.file) ? cache.file : names.find(n => n.startsWith(`${key}-`) && snapshot.test(n));
    if (!name) return undefined;
    const [, , base, head] = snapshot.exec(name)!;
    const handle = await fs.open(path.join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > maxPackBytes) return undefined;
      const args = ['--git-dir', gitDir];
      await runHardenedGitChecked({
        args: [...args, 'index-pack', '--stdin', '--strict'],
        stdinFd: handle.fd, signal,
      });
      // Only these private negotiation tips can come from the cache. The
      // authoritative refs and requested SHAs are still fetched from GitHub.
      await runHardenedGitChecked({
        args: [...args, 'update-ref', '--stdin'], signal,
        stdinText: `update refs/cache/base ${base}\nupdate refs/cache/head ${head}\n`,
      });
      await handle.utimes(new Date(), new Date());
      console.info(`[review-cache] hit ${key.slice(0, 12)} bytes=${stat.size}`);
      return name;
    } finally {
      await handle.close();
    }
  } catch (error) {
    signal?.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[review-cache] invalid snapshot, fetching from origin');
    return undefined;
  }
}

// The deployment runs one worker (Recreate). Serialize publication and LRU
// eviction. Readers keep an open file descriptor even if a newer pack wins.
export async function saveReviewPack(cache: ReviewCache, gitDir: string, signal?: AbortSignal): Promise<void> {
  const { root, file, key } = cache;
  try {
    await fs.mkdir(root, { recursive: true });
    const temp = await fs.mkdtemp(path.join(root, '.writing-'));
    try {
      const [, , base, head] = snapshot.exec(file)!;
      // Git 2.39 stages named packs in the local object store. Stream to
      // the cache filesystem so only the final, same-volume rename is needed.
      const pack = path.join(temp, 'snapshot.pack');
      const output = await fs.open(pack, 'wx', 0o600);
      try {
        await runHardenedGitChecked({
          args: ['--git-dir', gitDir, 'pack-objects', '-q', '--revs', '--stdout'],
          stdinText: `${base}\n${head}\n`,
          stdoutFd: output.fd,
          signal,
        });
      } finally {
        await output.close();
      }
      const { size } = await fs.stat(pack);
      if (size > maxPackBytes) return;
      await withRepoLock('review-cache:publish', async () => {
        signal?.throwIfAborted();
        const entries = await fs.readdir(root);
        const volume = await fs.statfs(root);
        const budget = Math.min(6 * 1024 ** 3, Math.floor(volume.blocks * volume.bsize * 0.75));
        const files = await Promise.all(entries.filter(n => snapshot.test(n)).map(async name => {
          const location = path.join(root, name);
          const stat = await fs.lstat(location);
          return { name, location, size: stat.size, mtime: stat.mtimeMs };
        }));
        await fs.rename(pack, path.join(root, file));
        let used = size;
        for (const old of files.sort((a, b) => b.mtime - a.mtime)) {
          if (old.name === file) continue;
          if (old.name.startsWith(`${key}-`) || used + old.size > budget) await fs.unlink(old.location);
          else used += old.size;
        }
        console.info(`[review-cache] stored ${key.slice(0, 12)} bytes=${size}`);
      });
    } finally {
      await fs.rm(temp, { recursive: true, force: true });
    }
  } catch {
    signal?.throwIfAborted();
    console.warn('[review-cache] could not save snapshot');
  }
}
