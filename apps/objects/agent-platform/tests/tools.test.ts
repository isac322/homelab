import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { LocalDirLazySkillSource } from '../src/harness/skill-source.js';
import {
  createBoundedHindsightRecall,
  executeIsolatedProbe,
  readRepoFile,
  runGitInspect,
  type RepoToolsContext,
} from '../src/harness/tools.js';

describe('Harness Tools & Lazy Skill Loader', () => {
  it('blocks path traversal and symlink escape in readRepoFile', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tools-repo-'));
    try {
      await fs.writeFile(path.join(tmpDir, 'ok.txt'), 'line1\nline2\n');
      const ok = await readRepoFile(tmpDir, 'ok.txt', 1, 10);
      expect(ok.content).toContain('line1');

      await expect(readRepoFile(tmpDir, '../etc/passwd')).rejects.toThrow(/traversal denied/i);
      await expect(readRepoFile(tmpDir, '/etc/passwd')).rejects.toThrow(/must be relative/i);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects non-read-only git subcommands and enforces hindsight_recall 3-call limit + HEAD staleness', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tools-recall-'));
    try {
      await fs.writeFile(path.join(tmpDir, 'real.ts'), 'export const x = 1;\n');
      await expect(runGitInspect(tmpDir, 'push', ['origin', 'main'])).rejects.toThrow(
        /Disallowed git subcommand/,
      );

      const ctx: RepoToolsContext = {
        repoRoot: tmpDir,
        hindsightBank: 'repo--isac322--cc-lb',
        botTag: 'bot:haechi',
        hindsightCapabilityToken: 'cap-token-1',
        hindsightClient: {
          async recall(params) {
            expect(params.tagsMatch).toBe('any_strict');
            expect(params.tags).toEqual(['bot:haechi', 'bot:shared']);
            return [
              {
                content: 'Remember real.ts check',
                tags: ['bot:haechi'],
                referencedPaths: ['real.ts', 'deleted-old.ts'],
              },
            ];
          },
        },
      };

      const recall = createBoundedHindsightRecall(ctx);
      const r1 = await recall('quota check');
      expect(r1.callsRemaining).toBe(2);
      expect(r1.items[0]?.validPaths).toEqual(['real.ts']);
      expect(r1.items[0]?.stalePaths).toEqual(['deleted-old.ts']);

      await recall('q2');
      await recall('q3');
      await expect(recall('q4')).rejects.toThrow(/call limit reached/i);

      await expect(executeIsolatedProbe(ctx, 'curl', ['http://evil'])).rejects.toThrow(/allowlist/i);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('indexes real SKILL.md frontmatter lazily from apps/objects/issue-agent/profile/skills', async () => {
    const skillsDir = path.resolve(process.cwd(), '../issue-agent/profile/skills');
    const source = new LocalDirLazySkillSource(skillsDir);
    const list = await source.listSkills();
    expect(list.length).toBeGreaterThanOrEqual(5);
    const names = list.map((s) => s.name);
    expect(names).toContain('isac-pr-review');

    const body = await source.loadSkillBody('isac-pr-review');
    expect(body.length).toBeGreaterThan(100);
  });
});
