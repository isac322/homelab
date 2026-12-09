import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('Codex playbooks and image copy lint', () => {
  it('removes legacy skills bundle and replaces with compact playbooks', async () => {
    const skillsExists = await fs
      .access(path.join(ROOT_DIR, 'skills'))
      .then(() => true)
      .catch(() => false);
    expect(skillsExists).toBe(false);

    const legacyPrReviewExists = await fs
      .access(path.join(ROOT_DIR, 'codex/pr-review.md'))
      .then(() => true)
      .catch(() => false);
    expect(legacyPrReviewExists).toBe(false);

    const playbooksDir = path.join(ROOT_DIR, 'codex/playbooks');
    const files = (await fs.readdir(playbooksDir)).sort();
    expect(files).toEqual(['issue-implement.md', 'issue-triage.md', 'pr-review.md']);

    let totalLines = 0;
    for (const file of files) {
      const content = await fs.readFile(path.join(playbooksDir, file), 'utf8');
      totalLines += content.split('\n').length;
    }
    expect(totalLines).toBeLessThan(650);
  });

  it('wires every referenced /etc/codex playbook path into runtime prompts and Dockerfiles', async () => {
    const [agentsMd, codexRunnerTs, contractsTs, dockerfile, dockerfileBuilder] = await Promise.all([
      fs.readFile(path.join(ROOT_DIR, 'codex/AGENTS.md'), 'utf8'),
      fs.readFile(path.join(ROOT_DIR, 'src/harness/codex-runner.ts'), 'utf8'),
      fs.readFile(path.join(ROOT_DIR, 'src/bulgasari/contracts.ts'), 'utf8'),
      fs.readFile(path.join(ROOT_DIR, 'Dockerfile'), 'utf8'),
      fs.readFile(path.join(ROOT_DIR, 'Dockerfile.builder'), 'utf8'),
    ]);

    const referencedPaths = new Set<string>();
    for (const text of [agentsMd, codexRunnerTs, contractsTs]) {
      for (const m of text.matchAll(/\/etc\/codex\/[A-Za-z0-9_./-]+\.md/g)) {
        referencedPaths.add(m[0]);
      }
    }

    expect([...referencedPaths].sort()).toEqual([
      '/etc/codex/playbooks/issue-implement.md',
      '/etc/codex/playbooks/issue-triage.md',
      '/etc/codex/playbooks/pr-review.md',
    ]);

    for (const ref of referencedPaths) {
      const rel = ref.replace('/etc/codex/', 'codex/');
      await expect(fs.access(path.join(ROOT_DIR, rel))).resolves.toBeUndefined();
    }

    expect(dockerfile).toContain('agent-platform/codex/playbooks/pr-review.md /etc/codex/playbooks/');
    expect(dockerfileBuilder).toContain(
      'agent-platform/codex/playbooks/issue-triage.md agent-platform/codex/playbooks/issue-implement.md /etc/codex/playbooks/',
    );
    expect(dockerfile).not.toContain('/etc/codex/skills');
    expect(dockerfileBuilder).not.toContain('/etc/codex/skills');
  });

  it('forbids deleted skill names, workflow write permission instructions, and auto-merge hints', async () => {
    const filesToCheck = [
      'codex/AGENTS.md',
      'codex/config.toml',
      'codex/managed_config.toml',
      'codex/builder_managed_config.toml',
      'codex/playbooks/pr-review.md',
      'codex/playbooks/issue-triage.md',
      'codex/playbooks/issue-implement.md',
      'src/harness/codex-runner.ts',
      'src/bulgasari/contracts.ts',
    ];
    const forbiddenPatterns = [
      '/etc/codex/skills',
      'isac-issue-triage',
      'isac-issue-to-pr',
      'isac-multi-agent-consensus',
      'isac-decision-brief',
      'isac-github-publishing',
      'five-whys-root-cause-analysis',
      'issue-validation',
      'autoMerge',
      'squashMerge',
      'Workflow file changes (`.github/workflows/*`) are permitted',
    ];

    for (const rel of filesToCheck) {
      const content = await fs.readFile(path.join(ROOT_DIR, rel), 'utf8');
      for (const pat of forbiddenPatterns) {
        expect(content, `${rel} still contains forbidden string ${pat}`).not.toContain(pat);
      }
    }
  });
});
