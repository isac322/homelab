import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ThreadEvent } from '@openai/codex-sdk';
import { describe, expect, it } from 'vitest';
import type { RepoProfile } from '../src/config/profiles.js';
import { CODEX_TRIAGE_OUTPUT_SCHEMA } from '../src/bulgasari/contracts.js';
import {
  applyModelBaseUrl,
  buildCodexProcessEnv,
  CODEX_PR_REVIEW_OUTPUT_SCHEMA,
  prepareIsolatedCodexHome,
  runBulgasariCodexTask,
  runCodexPrReview,
} from '../src/harness/codex-runner.js';

const testProfile: RepoProfile = {
  repo: 'isac322/cc-lb',
  projectOwner: 'isac322',
  visualPaths: [],
};

const sampleModelApiConfig = [
  'model_provider = "model-api"',
  '',
  '[features]',
  'standalone_web_search = true',
  '',
  '[model_providers.model-api]',
  'name = "OpenAI"',
  'env_key = "MODEL_API_KEY"',
  'wire_api = "responses"',
  'supports_websockets = true',
  'supports_standalone_web_search = true',
  '',
  '[model_providers.model-api.capabilities]',
  'external_web_access = true',
  'remote_compaction = "v2"',
  '',
  '[model_providers.model-api.http_headers]',
  'x-openai-actor-authorization = "1"',
  '',
  '[model_providers.model-api.env_http_headers]',
  'CF-Access-Client-Id = "CF_ACCESS_CLIENT_ID"',
  'CF-Access-Client-Secret = "CF_ACCESS_CLIENT_SECRET"',
  '',
].join('\n');

describe('codex-runner isolation, env filtering, structured memory, and streamed execution', () => {
  it('prepares isolated CODEX_HOME with top-level realtime URL and [model_providers.model-api] endpoints', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-prep-'));
    const etcDir = path.join(tmpRoot, 'etc-codex');
    const workDir = path.join(tmpRoot, 'work');
    const repoRoot = path.join(tmpRoot, 'pr-repo');
    await fs.mkdir(etcDir, { recursive: true });
    await fs.mkdir(repoRoot, { recursive: true });
    await fs.writeFile(path.join(etcDir, 'AGENTS.md'), '# Global Instructions\n');
    await fs.writeFile(path.join(etcDir, 'config.toml'), sampleModelApiConfig);

    const modelBaseUrl = 'https://model-api.example.invalid/openai/backend-api/codex';

    try {
      const fastHome = await prepareIsolatedCodexHome({
        baseDir: workDir,
        repoRoot,
        etcCodexDir: etcDir,
        enableCodeGraph: false,
        modelBaseUrl: `${modelBaseUrl}/`,
      });

      const agentsMd = await fs.readFile(path.join(fastHome, 'AGENTS.md'), 'utf8');
      const fastConfigToml = await fs.readFile(path.join(fastHome, 'config.toml'), 'utf8');

      expect(agentsMd).toBe('# Global Instructions\n');
      expect(fastConfigToml).toContain('model_provider = "model-api"');
      expect(fastConfigToml).toContain(`experimental_realtime_ws_base_url = "${modelBaseUrl}/realtime"`);
      expect(fastConfigToml).toContain(`base_url = "${modelBaseUrl}"`);
      expect(fastConfigToml).toContain(`model_catalog_url = "${modelBaseUrl}/models"`);

      const realtimeIdx = fastConfigToml.indexOf(`experimental_realtime_ws_base_url = "${modelBaseUrl}/realtime"`);
      const featuresIdx = fastConfigToml.indexOf('[features]');
      const providerIdx = fastConfigToml.indexOf('[model_providers.model-api]');
      const baseUrlIdx = fastConfigToml.indexOf(`base_url = "${modelBaseUrl}"`);
      const catalogIdx = fastConfigToml.indexOf(`model_catalog_url = "${modelBaseUrl}/models"`);
      const capabilitiesIdx = fastConfigToml.indexOf('[model_providers.model-api.capabilities]');
      const headersIdx = fastConfigToml.indexOf('[model_providers.model-api.http_headers]');
      const envHeadersIdx = fastConfigToml.indexOf('[model_providers.model-api.env_http_headers]');

      expect(realtimeIdx).toBeGreaterThanOrEqual(0);
      expect(realtimeIdx).toBeLessThan(featuresIdx);
      expect(baseUrlIdx).toBeGreaterThan(providerIdx);
      expect(catalogIdx).toBeGreaterThan(providerIdx);
      expect(baseUrlIdx).toBeLessThan(capabilitiesIdx);
      expect(catalogIdx).toBeLessThan(capabilitiesIdx);
      expect(capabilitiesIdx).toBeLessThan(headersIdx);
      expect(headersIdx).toBeLessThan(envHeadersIdx);
      expect(fastConfigToml).toContain('CF-Access-Client-Id = "CF_ACCESS_CLIENT_ID"');
      expect(fastConfigToml).toContain('CF-Access-Client-Secret = "CF_ACCESS_CLIENT_SECRET"');
      expect(fastConfigToml).toContain(`[projects.${JSON.stringify(repoRoot)}]`);
      expect(fastConfigToml).toContain('trust_level = "untrusted"');
      expect(fastConfigToml).not.toContain('[mcp_servers.codegraph]');

      const deepHome = await prepareIsolatedCodexHome({
        baseDir: workDir,
        repoRoot,
        etcCodexDir: etcDir,
        enableCodeGraph: true,
        modelBaseUrl,
      });
      const deepConfigToml = await fs.readFile(path.join(deepHome, 'config.toml'), 'utf8');
      expect(deepConfigToml).toContain('[mcp_servers.codegraph]');
      expect(deepConfigToml).toContain('CODEGRAPH_MCP_TOOLS');

      const minimal = applyModelBaseUrl('model_provider = "model-api"\n', `${modelBaseUrl}/`);
      expect(minimal).toContain(`experimental_realtime_ws_base_url = "${modelBaseUrl}/realtime"`);
      expect(minimal).toContain('[model_providers.model-api]');
      expect(minimal).toContain(`base_url = "${modelBaseUrl}"`);
      expect(minimal).toContain(`model_catalog_url = "${modelBaseUrl}/models"`);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('builds minimal allowlisted Codex env without leaking parent secrets', () => {
    const oldOpenAi = process.env.OPENAI_API_KEY;
    const oldAws = process.env.AWS_SECRET_ACCESS_KEY;
    const oldGh = process.env.GITHUB_TOKEN;
    const oldModelApi = process.env.MODEL_API_KEY;
    const oldCfId = process.env.CF_ACCESS_CLIENT_ID;
    const oldCfSecret = process.env.CF_ACCESS_CLIENT_SECRET;
    process.env.OPENAI_API_KEY = 'sk-secret-do-not-leak';
    process.env.AWS_SECRET_ACCESS_KEY = 'aws-secret-do-not-leak';
    process.env.GITHUB_TOKEN = 'ghp-secret-do-not-leak';
    process.env.MODEL_API_KEY = 'parent-model-key-should-not-auto-leak';
    process.env.CF_ACCESS_CLIENT_ID = 'parent-cf-id-should-not-auto-leak';
    process.env.CF_ACCESS_CLIENT_SECRET = 'parent-cf-secret-should-not-auto-leak';

    try {
      const envWithoutKey = buildCodexProcessEnv({
        codexHome: '/workspace/run-1/codex-home',
        homeDir: '/workspace/home',
        ghConfigDir: '/run/agent-platform/github',
      });

      expect(envWithoutKey.CODEX_HOME).toBe('/workspace/run-1/codex-home');
      expect(envWithoutKey.HOME).toBe('/workspace/home');
      expect(envWithoutKey.GH_CONFIG_DIR).toBe('/run/agent-platform/github');
      expect(envWithoutKey.MODEL_API_KEY).toBeUndefined();
      expect(envWithoutKey.CF_ACCESS_CLIENT_ID).toBeUndefined();
      expect(envWithoutKey.CF_ACCESS_CLIENT_SECRET).toBeUndefined();
      expect(envWithoutKey.OPENAI_API_KEY).toBeUndefined();
      expect(envWithoutKey.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(envWithoutKey.GITHUB_TOKEN).toBeUndefined();
      expect(JSON.stringify(envWithoutKey)).not.toContain('secret-do-not-leak');

      const envWithKey = buildCodexProcessEnv({
        codexHome: '/workspace/run-1/codex-home',
        homeDir: '/workspace/home',
        ghConfigDir: '/run/agent-platform/github',
        modelApiKey: 'explicit-model-api-key',
        cfAccessClientId: '  5f42.access  ',
        cfAccessClientSecret: 'explicit-cf-secret',
      });

      expect(envWithKey.MODEL_API_KEY).toBe('explicit-model-api-key');
      expect(envWithKey.CF_ACCESS_CLIENT_ID).toBe('5f42.access');
      expect(envWithKey.CF_ACCESS_CLIENT_SECRET).toBe('explicit-cf-secret');
      expect(envWithKey.OPENAI_API_KEY).toBeUndefined();
      expect(envWithKey.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(envWithKey.GITHUB_TOKEN).toBeUndefined();

      const envWithBlankCf = buildCodexProcessEnv({
        codexHome: '/workspace/run-1/codex-home',
        homeDir: '/workspace/home',
        cfAccessClientId: '   ',
        cfAccessClientSecret: '',
      });
      expect(envWithBlankCf.CF_ACCESS_CLIENT_ID).toBeUndefined();
      expect(envWithBlankCf.CF_ACCESS_CLIENT_SECRET).toBeUndefined();
    } finally {
      if (oldOpenAi === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = oldOpenAi;
      if (oldAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
      else process.env.AWS_SECRET_ACCESS_KEY = oldAws;
      if (oldGh === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = oldGh;
      if (oldModelApi === undefined) delete process.env.MODEL_API_KEY;
      else process.env.MODEL_API_KEY = oldModelApi;
      if (oldCfId === undefined) delete process.env.CF_ACCESS_CLIENT_ID;
      else process.env.CF_ACCESS_CLIENT_ID = oldCfId;
      if (oldCfSecret === undefined) delete process.env.CF_ACCESS_CLIENT_SECRET;
      else process.env.CF_ACCESS_CLIENT_SECRET = oldCfSecret;
    }
  });

  it('injects structured thread memory and mention context without profile invariants', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-run-'));
    const etcDir = path.join(tmpRoot, 'etc-codex');
    const repoRoot = path.join(tmpRoot, 'repo');
    await fs.mkdir(etcDir, { recursive: true });
    await fs.mkdir(repoRoot, { recursive: true });
    await fs.writeFile(path.join(etcDir, 'AGENTS.md'), '# Agents');
    await fs.writeFile(path.join(etcDir, 'config.toml'), sampleModelApiConfig);

    let capturedCodexHome = '';
    let capturedWorkingDir = '';
    let capturedModel: string | undefined;
    let capturedEffort: unknown;
    let capturedPrompt = '';
    let capturedSchema: unknown;
    let capturedSignal: AbortSignal | undefined;
    const progressEvents: string[] = [];
    const controller = new AbortController();
    const previousModel = process.env.CODEX_MODEL;
    delete process.env.CODEX_MODEL;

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
              { author: 'haechibot[bot]', role: 'bot', body: '**[P1] Bad migration**' },
              { author: 'isac322', role: 'maintainer', body: 'Runbook specifies forward-only.' },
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
            resumeThread() {
              throw new Error('unused');
            },
            startThread(threadOpts) {
              capturedWorkingDir = threadOpts?.workingDirectory ?? '';
              capturedModel = threadOpts?.model;
              capturedEffort = threadOpts?.modelReasoningEffort;
              return {
                async runStreamed(prompt: unknown, turnOpts?: { outputSchema?: unknown; signal?: AbortSignal }) {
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
      expect(capturedModel).toBe('gpt-6.1-terra');
      expect(output.model).toBe(capturedModel);
      expect(capturedEffort).toBe('medium');
      expect(capturedSignal).toBe(controller.signal);
      expect(capturedPrompt).not.toContain('Repository invariants');
      expect(capturedPrompt).toContain('origin/master');
      expect(capturedPrompt).toContain('prev789 -> current head head456');
      expect(capturedPrompt).toContain('@haechibot check migration');
      expect(capturedPrompt).toContain('PRRT_open');
      expect(capturedPrompt).toContain('THREAD_COMMENT_MAINTAINER_BY_isac322');
      expect(capturedPrompt).toContain('Runbook specifies forward-only.');
      expect(capturedSchema).toBe(CODEX_PR_REVIEW_OUTPUT_SCHEMA);
      expect(output.threadActions).toHaveLength(1);
      expect(output.threadActions[0]?.action).toBe('withdraw');
      expect(progressEvents).toEqual(['thread.started', 'item.completed', 'turn.completed']);

      await expect(fs.access(capturedCodexHome)).rejects.toThrow();
    } finally {
      if (previousModel === undefined) delete process.env.CODEX_MODEL;
      else process.env.CODEX_MODEL = previousModel;
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('runs runBulgasariCodexTask with persistent CODEX_HOME, CodeGraph enabled, resume fallback, and schema correction turn', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-bulgasari-test-'));
    try {
      const repoRoot = path.join(tmpRoot, 'wt');
      const etcDir = path.join(tmpRoot, 'etc-codex');
      const persistentCodexHome = path.join(tmpRoot, '.codex-issues', 'issue-10');
      await fs.mkdir(repoRoot, { recursive: true });
      await fs.mkdir(etcDir, { recursive: true });
      await fs.writeFile(
        path.join(etcDir, 'config.toml'),
        'model_provider = "model-api"\n[model_providers.model-api]\nwire_api = "responses"\n',
      );
      await fs.writeFile(path.join(etcDir, 'AGENTS.md'), '# sys');

      let resumeAttempted = false;
      let startCalled = false;
      let turnCalls = 0;
      const origDockerHost = process.env.DOCKER_HOST;
      process.env.DOCKER_HOST = 'unix:///run/issue-agent-docker/docker.sock';

      try {
        const result = await runBulgasariCodexTask({
          runId: 'deliv-10',
          repo: 'isac322/cc-lb',
          issueNumber: 10,
          defaultBranch: 'master',
          mode: 'triage',
          title: 'Secret leak',
          body: 'Token appears in log',
          actor: 'isac322',
          actorTrusted: true,
          profile: { repo: 'isac322/cc-lb', projectOwner: 'isac322', visualPaths: [] },
          repoRoot,
          persistentCodexHome,
          enableCodeGraph: true,
          resumeThreadId: 'stale-thread-id',
          priorTurnCount: 1,
          etcCodexDir: etcDir,
          modelBaseUrl: 'https://api.example.invalid/openai/backend-api/codex',
          modelApiKey: 'test-key',
          codexFactory: (env) => {
            expect(env.DOCKER_HOST).toBe('unix:///run/issue-agent-docker/docker.sock');
            return {
              resumeThread() {
                resumeAttempted = true;
                throw new Error('session expired');
              },
              startThread() {
                startCalled = true;
                return {
                  async runStreamed(_prompt: unknown, turnOpts?: { outputSchema?: unknown }) {
                    expect(turnOpts?.outputSchema).toBe(CODEX_TRIAGE_OUTPUT_SCHEMA);
                    turnCalls += 1;
                    async function* gen(): AsyncGenerator<ThreadEvent> {
                      yield { type: 'thread.started', thread_id: 'fresh-th-10' };
                      yield {
                        type: 'item.completed',
                        item: {
                          id: `m-${turnCalls}`,
                          type: 'agent_message',
                          text:
                            turnCalls === 1
                              ? // 1st turn intentionally fails cross-field validation (`implement` without brief)
                                JSON.stringify({
                                  status: 'triaged',
                                  verdict: 'CONFIRMED_CURRENT',
                                  fault_domain: 'product',
                                  duplicate_of: null,
                                  labels: { add: ['repro:reproduced', 'bug'], remove: [] },
                                  comment: 'Confirmed root cause.',
                                  next_action: 'implement',
                                  implementation_brief: null,
                                  questions: [],
                                  summary: 'Confirmed',
                                  blockers: [],
                                  security_advisory: null,
                                })
                              : JSON.stringify({
                                  status: 'triaged',
                                  verdict: 'CONFIRMED_CURRENT',
                                  fault_domain: 'product',
                                  duplicate_of: null,
                                  labels: { add: ['repro:reproduced', 'bug'], remove: [] },
                                  comment: 'Confirmed root cause.',
                                  next_action: 'implement',
                                  implementation_brief: 'Redact token before logging.',
                                  questions: [],
                                  summary: 'Confirmed',
                                  blockers: [],
                                  security_advisory: null,
                                }),
                        },
                      };
                      yield {
                        type: 'turn.completed',
                        usage: {
                          input_tokens: 150,
                          cached_input_tokens: 100,
                          cache_write_input_tokens: 0,
                          output_tokens: 50,
                          reasoning_output_tokens: 10,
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

        expect(resumeAttempted).toBe(true);
        expect(startCalled).toBe(true);
        expect(turnCalls).toBe(2);
        expect(result.codexThreadId).toBe('fresh-th-10');
        expect(result.resumed).toBe(false);
        expect(result.triageResult?.implementation_brief).toBe('Redact token before logging.');

        const persistedCfg = await fs.readFile(path.join(persistentCodexHome, 'config.toml'), 'utf8');
        expect(persistedCfg).toContain('[mcp_servers.codegraph]');
        expect(persistedCfg).toContain('service_tier = "fast"');

        // Cumulative ~1.2M input_tokens across triage still resumes; >=4M starts fresh
        const makeResultGen = (tid: string, text: string) =>
          (async function* (): AsyncGenerator<ThreadEvent> {
            yield { type: 'thread.started', thread_id: tid };
            yield { type: 'item.completed', item: { id: 'm', type: 'agent_message', text } };
            yield {
              type: 'turn.completed',
              usage: { input_tokens: 100, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0 },
            };
          })();
        const implJson = JSON.stringify({
          status: 'ready',
          pr: { title: 'fix', body: 'Fixes #1' },
          issue_comment: null,
          questions: [],
          summary: 'done',
          blockers: [],
          local_checks: [{ command: 'go test ./...', exit_code: 0 }],
          visual_evidence_manifest: null,
        });

        let sawResumeAt12M = false;
        const r1 = await runBulgasariCodexTask({
          runId: 'r-12m',
          repo: 'isac322/cc-lb',
          issueNumber: 1,
          defaultBranch: 'master',
          mode: 'implement',
          title: 't',
          body: 'b',
          actor: 'isac322',
          actorTrusted: true,
          profile: { repo: 'isac322/cc-lb', projectOwner: 'isac322', visualPaths: [] },
          repoRoot,
          persistentCodexHome,
          resumeThreadId: 'th-prev',
          priorTurnCount: 1,
          priorLastInputTokens: 1_200_000,
          etcCodexDir: etcDir,
          modelBaseUrl: 'https://api.example.invalid/openai/backend-api/codex',
          modelApiKey: 'test-key',
          codexFactory: () => ({
            resumeThread() {
              sawResumeAt12M = true;
              return { async runStreamed() { return { events: makeResultGen('th-prev', implJson) }; } } as never;
            },
            startThread() {
              throw new Error('should not start fresh at 1.2M cumulative tokens');
            },
          }),
        });
        expect(sawResumeAt12M).toBe(true);
        expect(r1.resumed).toBe(true);

        let sawFreshAt5M = false;
        let capturedFreshPrompt = '';
        const r2 = await runBulgasariCodexTask({
          runId: 'r-5m',
          repo: 'isac322/cc-lb',
          issueNumber: 1,
          defaultBranch: 'master',
          mode: 'implement',
          title: 't',
          body: 'b',
          actor: 'isac322',
          actorTrusted: true,
          profile: { repo: 'isac322/cc-lb', projectOwner: 'isac322', visualPaths: [] },
          repoRoot,
          persistentCodexHome,
          resumeThreadId: 'th-prev',
          priorTurnCount: 1,
          priorLastInputTokens: 5_000_000,
          priorSummaryHandoff: 'HANDOFF_SUMMARY_MUST_SURVIVE_LIMIT',
          etcCodexDir: etcDir,
          modelBaseUrl: 'https://api.example.invalid/openai/backend-api/codex',
          modelApiKey: 'test-key',
          codexFactory: () => ({
            resumeThread() {
              throw new Error('should not resume at 5M cumulative tokens');
            },
            startThread() {
              sawFreshAt5M = true;
              return {
                async runStreamed(prompt: unknown) {
                  capturedFreshPrompt = typeof prompt === 'string' ? prompt : '';
                  return { events: makeResultGen('th-new', implJson) };
                },
              } as never;
            },
          }),
        });
        expect(sawFreshAt5M).toBe(true);
        expect(r2.resumed).toBe(false);
        expect(capturedFreshPrompt).toContain('HANDOFF_SUMMARY_MUST_SURVIVE_LIMIT');
      } finally {
        if (origDockerHost === undefined) delete process.env.DOCKER_HOST;
        else process.env.DOCKER_HOST = origDockerHost;
      }
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
