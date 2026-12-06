import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadRepoProfile } from '../src/config/profiles.js';
import {
  buildContextPack,
  TEMPORAL_INLINE_PAYLOAD_LIMIT_BYTES,
} from '../src/context-pack/builder.js';

const PROFILES_DIR = path.resolve(process.cwd(), 'profiles');

describe('Step-1 Context Pack Builder', () => {
  it('extracts changed symbols, caller table via rg, visualPaths matches, and excerpts', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ctx-pack-'));
    try {
      await fs.mkdir(path.join(tmpDir, 'crates/cc-lb-admin/web/src'), { recursive: true });
      await fs.writeFile(
        path.join(tmpDir, 'crates/cc-lb-admin/web/src/quota.ts'),
        'export function computeRemaining(limit: number, used: number) {\n  return Math.max(0, limit - used);\n}\n',
      );
      await fs.writeFile(
        path.join(tmpDir, 'crates/cc-lb-admin/web/src/app.ts'),
        'import { computeRemaining } from "./quota";\nexport const left = computeRemaining(100, 10);\n',
      );

      const ccLb = await loadRepoProfile('isac322/cc-lb', PROFILES_DIR);
      const diff = [
        'diff --git a/crates/cc-lb-admin/web/src/quota.ts b/crates/cc-lb-admin/web/src/quota.ts',
        '--- a/crates/cc-lb-admin/web/src/quota.ts',
        '+++ b/crates/cc-lb-admin/web/src/quota.ts',
        '@@ -1,2 +1,3 @@',
        ' export function computeRemaining(limit: number, used: number) {',
        '+  if (limit < 0) return 0;',
        '   return Math.max(0, limit - used);',
      ].join('\n');

      const pack = await buildContextPack({
        repoRoot: tmpDir,
        profile: ccLb,
        prNumber: 77,
        baseSha: 'aaa',
        headSha: 'bbb',
        unifiedDiff: diff,
      });

      expect(pack.visualChanged).toBe(true);
      expect(pack.changedSymbols).toContain('computeRemaining');
      expect(pack.callerTable.some((c) => c.file.endsWith('app.ts'))).toBe(true);
      expect(pack.excerpts).toHaveLength(1);
      expect(pack.spilloverRequired).toBe(false);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('sets spilloverRequired and S3 artifactRef when Context Pack exceeds 64 KiB', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ctx-spill-'));
    try {
      await fs.mkdir(path.join(tmpDir, 'crates/cc-lb-admin/web/src'), { recursive: true });
      const bigBody = Array.from({ length: 1200 }, (_, i) => `export const line_${i} = "${'x'.repeat(60)}";`).join('\n');
      await fs.writeFile(path.join(tmpDir, 'crates/cc-lb-admin/web/src/big.ts'), bigBody);

      const ccLb = await loadRepoProfile('isac322/cc-lb', PROFILES_DIR);
      const diff = [
        'diff --git a/crates/cc-lb-admin/web/src/big.ts b/crates/cc-lb-admin/web/src/big.ts',
        '--- a/crates/cc-lb-admin/web/src/big.ts',
        '+++ b/crates/cc-lb-admin/web/src/big.ts',
        '@@ -1,1 +1,2 @@',
        '+export const added = 1;',
      ].join('\n');

      const pack = await buildContextPack({
        repoRoot: tmpDir,
        profile: ccLb,
        prNumber: 99,
        baseSha: '111',
        headSha: '222',
        unifiedDiff: diff,
        maxExcerptLinesPerFile: 1100,
        s3SpilloverBaseUri: 's3://agent-artifacts/context-packs',
      });

      expect(pack.totalBytes).toBeGreaterThan(TEMPORAL_INLINE_PAYLOAD_LIMIT_BYTES);
      expect(pack.spilloverRequired).toBe(true);
      expect(pack.artifactRef?.uri).toBe(
        's3://agent-artifacts/context-packs/isac322/cc-lb/pr-99/222/context-pack.json',
      );
      expect(pack.artifactRef?.sha256).toBe(pack.sha256);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
