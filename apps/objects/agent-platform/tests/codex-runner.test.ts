import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ThreadEvent } from '@openai/codex-sdk';
import { describe, expect, it } from 'vitest';
import type { RepoProfile } from '../src/config/profiles.js';
import {
  applyCodexBaseUrl,
  buildCodexProcessEnv,
  CODEX_PR_REVIEW_OUTPUT_SCHEMA,
  prepareIsolatedCodexHome,
  runCodexPrReview,
} from '../src/harness/codex-runner.js';

const testProfile: RepoProfile = {
  repo: 'isac322/cc-lb',
  projectOwner: 'isac322',
};

const sampleCclbConfig = [
  'model_provider = "cclb"',
  '',
  '[features]',
  'standalone_web_search = true',
  '',
  '[model_providers.cclb]',
  'name = "OpenAI"',
  'env_key = "CC_LB_PROXY_KEY"',
  'wire_api = "responses"',
  'supports_websockets = true',
  '',
  '[model_providers.cclb.capabilities]',
  'external_web_access = true',
  'remote_compaction = "v2"',
  '',
  '[model_providers.cclb.http_headers]',
  'x-openai-actor-authorization = "cclb"',
  '',
].join('\n');

describe('codex-runner isolation, env filtering, structured memory, and streamed execution', () => {
  it('prepares isolated CODEX_HOME with cc-lb URLs scoped under [model_providers.cclb] and untrusted repo root', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-prep-'));
    const etcDir = path.join(tmpRoot, 'etc-codex');
    const workDir = path.join(tmpRoot, 'work');
    const repoRoot = path.join(tmpRoot, 'pr-repo');
    await fs.mkdir(etcDir, { recursive: true });
    await fs.mkdir(repoRoot, { recursive: true });
    await fs.writeFile(path.join(etcDir, 'AGENTS.md'), '# Global Instructions\n');
    await fs.writeFile(path.join(etcDir, 'config.toml'), sampleCclbConfig);

    try {
      const fastHome = await prepareIsolatedCodexHome({
        baseDir: workDir,
        repoRoot,
        etcCodexDir: etcDir,
        enableCodeGraph: false,
        codexBaseUrl: 'https://cc-lb-proxy.runbear.io/openai/backend-api/codex/',
      });

      const agentsMd = await fs.readFile(path.join(fastHome, 'AGENTS.md'), 'utf8');
      const fastConfigToml = await fs.readFile(path.join(fastHome, 'config.toml'), 'utf8');

      expect(agentsMd).toBe('# Global Instructions\n');
      expect(fastConfigToml).toContain('model_provider = "cclb"');
      expect(fastConfigToml).toContain('base_url = "https://cc-lb-proxy.runbear.io/openai/backend-api/codex"');
      expect(fastConfigToml).toContain(
        'model_catalog_url = "https://cc-lb-proxy.runbear.io/openai/backend-api/codex/models"',
      );
      const cclbIdx = fastConfigToml.indexOf('[model_providers.cclb]');
      const baseUrlIdx = fastConfigToml.indexOf('base_url = "https://cc-lb-proxy.runbear.io/openai/backend-api/codex"');
      const catalogIdx = fastConfigToml.indexOf(
        'model_catalog_url = "https://cc-lb-proxy.runbear.io/openai/backend-api/codex/models"',
      );
      const capabilitiesIdx = fastConfigToml.indexOf('[model_providers.cclb.capabilities]');
      const headersIdx = fastConfigToml.indexOf('[model_providers.cclb.http_headers]');
      expect(cclbIdx).toBeGreaterThanOrEqual(0);
      expect(baseUrlIdx).toBeGreaterThan(cclbIdx);
      expect(catalogIdx).toBeGreaterThan(cclbIdx);
      expect(baseUrlIdx).toBeLessThan(capabilitiesIdx);
      expect(catalogIdx).toBeLessThan(capabilitiesIdx);
      expect(capabilitiesIdx).toBeLessThan(headersIdx);
      expect(fastConfigToml).toContain(`[projects.${JSON.stringify(repoRoot)}]`);
      expect(fastConfigToml).toContain('trust_level = "untrusted"');
      expect(fastConfigToml).not.toContain('[mcp_servers.codegraph]');

      const deepHome = await prepareIsolatedCodexHome({
        baseDir: workDir,
        repoRoot,
        etcCodexDir: etcDir,
        enableCodeGraph: true,
        codexBaseUrl: 'https://cc-lb-proxy.runbear.io/openai/backend-api/codex',
      });
      const deepConfigToml = await fs.readFile(path.join(deepHome, 'config.toml'), 'utf8');
      expect(deepConfigToml).toContain('[mcp_servers.codegraph]');
      expect(deepConfigToml).toContain('CODEGRAPH_MCP_TOOLS');

      const minimal = applyCodexBaseUrl(
        'model_provider = "cclb"\n',
        'https://cc-lb-proxy.runbear.io/openai/backend-api/codex/',
      );
      expect(minimal).toContain('[model_providers.cclb]');
      expect(minimal).toContain('base_url = "https://cc-lb-proxy.runbear.io/openai/backend-api/codex"');
      expect(minimal).toContain(
        'model_catalog_url = "https://cc-lb-proxy.runbear.io/openai/backend-api/codex/models"',
      );
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('builds minimal allowlisted Codex env without leaking parent secrets', () => {
    const oldOpenAi = process.env.OPENAI_API_KEY;
    const oldAws = process.env.AWS_SECRET_ACCESS_KEY;
    const oldGh = process.env.GITHUB_TOKEN;
    const oldCcLb = process.env.CC_LB_PROXY_KEY;
    process.env.OPENAI_API_KEY = 'sk-secret-do-not-leak';
    process.env.AWS_SECRET_ACCESS_KEY = 'aws-secret-do-not-leak';
    process.env.GITHUB_TOKEN = 'ghp-secret-do-not-leak';
    process.env.CC_LB_PROXY_KEY = 'cclb-parent-env-should-not-auto-leak';

    try {
      const envWithoutKey = buildCodexProcessEnv({
        codexHome: '/workspace/run-1/codex-home',
        homeDir: '/workspace/home',
        ghConfigDir: '/run/agent-platform/github',
      });

      expect(envWithoutKey.CODEX_HOME).toBe('/workspace/run-1/codex-home');
      expect(envWithoutKey.HOME).toBe('/workspace/home');
      expect(envWithoutKey.GH_CONFIG_DIR).toBe('/run/agent-platform/github');
      expect(envWithoutKey.CC_LB_PROXY_KEY).toBeUndefined();
      expect(envWithoutKey.OPENAI_API_KEY).toBeUndefined();
      expect(envWithoutKey.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(envWithoutKey.GITHUB_TOKEN).toBeUndefined();
      expect(JSON.stringify(envWithoutKey)).not.toContain('secret-do-not-leak');

      const envWithKey = buildCodexProcessEnv({
        codexHome: '/workspace/run-1/codex-home',
        homeDir: '/workspace/home',
        ghConfigDir: '/run/agent-platform/github',
        ccLbProxyKey: 'cclb-explicit-proxy-key',
      });

      expect(envWithKey.CC_LB_PROXY_KEY).toBe('cclb-explicit-proxy-key');
      expect(envWithKey.OPENAI_API_KEY).toBeUndefined();
      expect(envWithKey.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(envWithKey.GITHUB_TOKEN).toBeUndefined();
    } finally {
      if (oldOpenAi === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = oldOpenAi;
      if (oldAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
      else process.env.AWS_SECRET_ACCESS_KEY = oldAws;
      if (oldGh === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = oldGh;
      if (oldCcLb === undefined) delete process.env.CC_LB_PROXY_KEY;
      else process.env.CC_LB_PROXY_KEY = oldCcLb;
    }
  });

  it('injects structured thread memory and mention context without profile invariants', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-run-'));
    const etcDir = path.join(tmpRoot, 'etc-codex');
    const repoRoot = path.join(tmpRoot, 'repo');
    await fs.mkdir(etcDir, { recursive: true });
    await fs.mkdir(repoRoot, { recursive: true });
    await fs.writeFile(path.join(etcDir, 'AGENTS.md'), '# Agents');
    await fs.writeFile(path.join(etcDir, 'config.toml'), sampleCclbConfig);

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
        baseRef: 'master',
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
        mentions: [{ commentId: 77, author: 'isac322', body: '@haechibot check migration' }],
        threads: [
          {
            threadId: 'PRRT_open',
            isResolved: false,
            resolvedByMaintainer: false,
            isOutdated: false,
            path: 'migrations/0185.sql',
            line: 5,
            side: 'RIGHT',
            fingerprint: 'fp123',
            severity: 'P1',
            isBlocking: true,
            maintainerParticipated: true,
            hasUnansweredHumanReply: true,
            comments: [
              { author: 'haechibot[bot]', role: 'bot', body: '**[P1] Bad migration**', createdAt: 't1' },
              { author: 'isac322', role: 'maintainer', body: 'Runbook specifies forward-only.', createdAt: 't2' },
            ],
          },
        ],
        incrementalScope: {
          available: true,
          changedFiles: ['migrations/0185.sql'],
          rightLinesByFile: { 'migrations/0185.sql': [{ start: 1, end: 10 }] },
          leftLinesByFile: {},
        },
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
                    yield {
                      type: 'item.completed',
                      item: {
                        id: 'msg-1',
                        type: 'agent_message',
                        text: JSON.stringify({
                          summary: 'Withdrawn per forward-only runbook.',
                          reviewBody: 'Verified runbook; withdrawing previous comment.',
                          findings: [],
                          threadActions: [
                            {
                              threadId: 'PRRT_open',
                              action: 'withdraw',
                              replyBody: 'Confirmed forward-only policy; withdrawing.',
                              resolve: true,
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
      expect(capturedSignal).toBe(controller.signal);
      expect(capturedPrompt).not.toContain('Repository invariants');
      expect(capturedPrompt).toContain('origin/master');
      expect(capturedPrompt).toContain('prev789 -> current head head456');
      expect(capturedPrompt).toContain('@haechibot check migration');
      expect(capturedPrompt).toContain('PRRT_open');
      expect(capturedPrompt).toContain('[maintainer] isac322');
      expect(capturedSchema).toBe(CODEX_PR_REVIEW_OUTPUT_SCHEMA);
      expect(output.threadActions).toHaveLength(1);
      expect(output.threadActions[0]?.action).toBe('withdraw');
      expect(progressEvents).toEqual(['thread.started', 'item.completed', 'turn.completed']);

      await expect(fs.access(capturedCodexHome)).rejects.toThrow();
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
