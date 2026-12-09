import { runHardenedGit } from './git-exec.js';

export const MAX_SCANNABLE_TEXT_BLOB_BYTES = 16 * 1024 * 1024;

export const SECRET_SCAN_PATTERNS = [
  /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/,
  /\b(?:ghp|ghs|gho|ghu|ghr)_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
] as const;

export function scanTextForSecretPatterns(text: string): RegExp | null {
  for (const pat of SECRET_SCAN_PATTERNS) {
    if (pat.test(text)) {
      return pat;
    }
  }
  return null;
}

/**
 * Accidental-leak DLP over the full pushed commit range (`baseSha..headSha`):
 * - Scans commit messages across `baseSha..headSha`
 * - Walks all added/modified objects in `git rev-list --objects baseSha..headSha`
 *   (catching secrets added in an intermediate commit and later deleted)
 * - Uses `git cat-file --batch-check` in a single pass and fails closed if object
 *   metadata/content cannot be read or exceeds `MAX_SCANNABLE_TEXT_BLOB_BYTES`
 */
export async function scanAddedBlobsForSecrets(params: {
  mirrorDir: string;
  baseSha: string;
  headSha: string;
}): Promise<void> {
  const msgRes = await runHardenedGit({
    args: ['--git-dir', params.mirrorDir, 'log', '--format=%H%n%B%n---END---', `${params.baseSha}..${params.headSha}`],
  });
  if (msgRes.code !== 0) {
    throw new Error(`Secret scan git log failed: ${msgRes.stderr.trim() || `exit ${msgRes.code}`}`);
  }
  if (scanTextForSecretPatterns(msgRes.stdout)) {
    throw new Error('Secret pattern detected in outgoing commit message; refusing push');
  }

  const revRes = await runHardenedGit({
    args: ['--git-dir', params.mirrorDir, 'rev-list', '--objects', `${params.baseSha}..${params.headSha}`],
  });
  if (revRes.code !== 0) {
    throw new Error(`Secret scan git rev-list failed: ${revRes.stderr.trim() || `exit ${revRes.code}`}`);
  }

  const pathBySha = new Map<string, string>();
  for (const line of revRes.stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const spaceIdx = trimmed.indexOf(' ');
    if (spaceIdx === -1) continue;
    const objSha = trimmed.slice(0, spaceIdx).trim();
    const objPath = trimmed.slice(spaceIdx + 1).trim();
    if (!objSha || !objPath || pathBySha.has(objSha)) continue;
    pathBySha.set(objSha, objPath);
  }
  if (pathBySha.size === 0) return;

  const batchRes = await runHardenedGit({
    args: ['--git-dir', params.mirrorDir, 'cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'],
    stdinText: `${[...pathBySha.keys()].join('\n')}\n`,
  });
  if (batchRes.code !== 0) {
    throw new Error(`Secret scan cat-file --batch-check failed: ${batchRes.stderr.trim() || `exit ${batchRes.code}`}`);
  }

  const blobEntries: Array<{ sha: string; path: string; size: number }> = [];
  for (const line of batchRes.stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    const sha = parts[0] ?? '';
    const type = parts[1] ?? '';
    const sizeStr = parts[2] ?? '';
    if (type === 'missing' || !type) {
      throw new Error(`Secret scan missing git object ${sha}; refusing push`);
    }
    if (type !== 'blob') continue;
    const size = Number.parseInt(sizeStr, 10);
    if (!Number.isFinite(size) || size < 0) {
      throw new Error(`Secret scan invalid blob size for ${sha}; refusing push`);
    }
    const objPath = pathBySha.get(sha) ?? sha;
    if (size > MAX_SCANNABLE_TEXT_BLOB_BYTES) {
      throw new Error(
        `Outgoing git blob ${sha} (${objPath}, ${size}B) exceeds DLP scan limit (${MAX_SCANNABLE_TEXT_BLOB_BYTES}B); refusing push`,
      );
    }
    blobEntries.push({ sha, path: objPath, size });
  }

  for (const entry of blobEntries) {
    const contentRes = await runHardenedGit({
      args: ['--git-dir', params.mirrorDir, 'cat-file', 'blob', entry.sha],
      asBuffer: true,
    });
    if (contentRes.code !== 0 || !contentRes.stdoutBuffer) {
      throw new Error(
        `Secret scan cat-file blob failed for ${entry.sha} (${entry.path}): ${contentRes.stderr.trim() || `exit ${contentRes.code}`}`,
      );
    }
    if (contentRes.stdoutBuffer.subarray(0, 8192).includes(0)) {
      continue;
    }
    if (scanTextForSecretPatterns(contentRes.stdout)) {
      throw new Error(`Secret pattern detected in outgoing git blob ${entry.sha} (${entry.path}); refusing push`);
    }
  }
}
