import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ThreadEvent } from '@openai/codex-sdk';
import { describe, expect, it } from 'vitest';
import type { RepoProfile } from '../src/config/profiles.js';
import {
  buildCodexProcessEnv,
  CODEX_PR_REVIEW_OUTPUT_SCHEMA,
  prepareIsolatedCodexHome,
  runCodexPrReview,
} from '../src/harness/codex-runner.js';

const testProfile: RepoProfile = {
  repo: 'isac322/cc-lb',
  projectOwner: 'isac322',
  defaultBranch: 'main',
  reviewInvariants: ['No blocking I/O across .await points.'],
};

describe('codex-runner isolation, env filtering, and streamed execution', () => {
  it('prepares isolated CODEX_HOME marking the PR worktree untrusted', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-prep-'));
    const etcDir = path.join(tmpRoot, 'etc-codex');
    const workDir = path.join(tmpRoot, 'work');
    const repoRoot = path.join(tmpRoot, 'pr-repo');
    await fs.mkdir(etcDir, { recursive: true });
    await fs.mkdir(repoRoot, { recursive: true });
    await fs.writeFile(path.join(etcDir, 'AGENTS.md'), '# Global Instructions\n');
    await fs.writeFile(path.join(etcDir, 'config.toml'), 'model_provider = "agent-platform"\n');

    try {
      const fastHome = await prepareIsolatedCodexHome({
        baseDir: workDir,
        repoRoot,
        etcCodexDir: etcDir,
        enableCodeGraph: false,
      });

      const agentsMd = await fs.readFile(path.join(fastHome, 'AGENTS.md'), 'utf8');
      const fastConfigToml = await fs.readFile(path.join(fastHome, 'config.toml'), 'utf8');

      expect(agentsMd).toBe('# Global Instructions\n');
      expect(fastConfigToml).toContain('model_provider = "agent-platform"');
      expect(fastConfigToml).toContain(`[projects.${JSON.stringify(repoRoot)}]`);
      expect(fastConfigToml).toContain('trust_level = "untrusted"');
      expect(fastConfigToml).not.toContain('[mcp_servers.codegraph]');

      const deepHome = await prepareIsolatedCodexHome({
        baseDir: workDir,
        repoRoot,
        etcCodexDir: etcDir,
        enableCodeGraph: true,
      });
      const deepConfigToml = await fs.readFile(path.join(deepHome, 'config.toml'), 'utf8');
      expect(deepConfigToml).toContain('[mcp_servers.codegraph]');
      expect(deepConfigToml).toContain('CODEGRAPH_MCP_TOOLS');
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('builds minimal allowlisted Codex env without leaking parent secrets', () => {
    const oldOpenAi = process.env.OPENAI_API_KEY;
    const oldAws = process.env.AWS_SECRET_ACCESS_KEY;
    const oldGh = process.env.GITHUB_TOKEN;
    process.env.OPENAI_API_KEY = 'sk-secret-do-not-leak';
    process.env.AWS_SECRET_ACCESS_KEY = 'aws-secret-do-not-leak';
    process.env.GITHUB_TOKEN = 'ghp-secret-do-not-leak';

    try {
      const env = buildCodexProcessEnv({
        codexHome: '/workspace/run-1/codex-home',
        homeDir: '/workspace/home',
        ghConfigDir: '/run/agent-platform/github',
      });

      expect(env.CODEX_HOME).toBe('/workspace/run-1/codex-home');
      expect(env.HOME).toBe('/workspace/home');
      expect(env.GH_CONFIG_DIR).toBe('/run/agent-platform/github');
      expect(env.OPENAI_API_KEY).toBeUndefined();
      expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(env.GITHUB_TOKEN).toBeUndefined();
      expect(JSON.stringify(env)).not.toContain('secret-do-not-leak');
    } finally {
      if (oldOpenAi === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = oldOpenAi;
      if (oldAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
      else process.env.AWS_SECRET_ACCESS_KEY = oldAws;
      if (oldGh === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = oldGh;
    }
  });

  it('runs streamed Codex review, emits progress, passes outputSchema + AbortSignal, and cleans up CODEX_HOME', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-run-'));
    const etcDir = path.join(tmpRoot, 'etc-codex');
    const repoRoot = path.join(tmpRoot, 'repo');
    await fs.mkdir(etcDir, { recursive: true });
    await fs.mkdir(repoRoot, { recursive: true });
    await fs.writeFile(path.join(etcDir, 'AGENTS.md'), '# Agents');
    await fs.writeFile(path.join(etcDir, 'config.toml'), 'model_provider = "agent-platform"\n');

    let capturedCodexHome = '';
    let capturedWorkingDir = '';
    let capturedEffort: unknown;
    let capturedPrompt = '';
    let capturedSchema: unknown;
    let capturedSignal: AbortSignal | undefined;
    const progressEvents: string[] = [];
    const controller = new AbortController();

    try {
      const output = await runCodexPrReview({
        repo: 'isac322/cc-lb',
        prNumber: 1390,
        baseRef: 'main',
        baseSha: 'base123',
        headSha: 'head456',
        round: 2,
        lastReviewedSha: 'prev789',
        reviewTier: 'fast',
        reasoningEffort: 'medium',
        enableCodeGraph: false,
        profile: testProfile,
        repoRoot,
        codexBaseDir: tmpRoot,
        homeDir: path.join(tmpRoot, 'home'),
        ghConfigDir: '/run/agent-platform/github',
        etcCodexDir: etcDir,
        signal: controller.signal,
        onProgress: (ev) => progressEvents.push(ev),
        codexFactory: (env) => {
          capturedCodexHome = env.CODEX_HOME ?? '';
          return {
            startThread(threadOpts) {
              capturedWorkingDir = threadOpts?.workingDirectory ?? '';
              capturedEffort = threadOpts?.modelReasoningEffort;
              return {
                async runStreamed(prompt, turnOpts) {
                  capturedPrompt = typeof prompt === 'string' ? prompt : '';
                  capturedSchema = turnOpts?.outputSchema;
                  capturedSignal = turnOpts?.signal;
                  async function* gen(): AsyncGenerator<ThreadEvent> {
                    yield { type: 'thread.started', thread_id: 'th-1' };
                    yield { type: 'turn.started' };
                    yield {
                      type: 'item.completed',
                      item: {
                        id: 'msg-1',
                        type: 'agent_message',
                        text: JSON.stringify({
                          summary: 'Found Node 22 build failure in site workspace.',
                          reviewBody: 'Blocking regression found during local verification.',
                          findings: [
                            {
                              id: 'f-1',
                              lens: 'correctness',
                              severity: 'P1',
                              path: 'site/package.json',
                              line: 12,
                              title: 'Astro 7.4.14 breaks build on Node 22.23.3',
                              evidence: 'bun run build exited 1 under Node 22.23.3.',
                              suggestion: 'Bump .node-version or keep compatible Astro release.',
                              touchedInCurrentRound: true,
                            },
                          ],
                        }),
                      },
                    };
                    yield {
                      type: 'turn.completed',
                      usage: {
                        input_tokens: 100,
                        cached_input_tokens: 50,
                        cache_write_input_tokens: 0,
                        output_tokens: 40,
                        reasoning_output_tokens: 20,
                      },
                    };
                  }
                  return { events: gen() };
                },
              } as never;
            },
          };
        },
      });

      expect(capturedWorkingDir).toBe(repoRoot);
      expect(capturedEffort).toBe('medium');
      expect(capturedPrompt).toContain('/etc/codex/pr-review.md');
      expect(capturedPrompt).toContain('prev789..head456');
      expect(capturedSchema).toBe(CODEX_PR_REVIEW_OUTPUT_SCHEMA);
      expect(capturedSignal).toBe(controller.signal);
      expect(progressEvents).toEqual(['thread.started', 'turn.started', 'item.completed', 'turn.completed']);
      expect(output.findings).toHaveLength(1);
      expect(output.findings[0]?.severity).toBe('P1');

      await expect(fs.access(capturedCodexHome)).rejects.toThrow();
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
