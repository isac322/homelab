import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  CODEX_IMPLEMENT_OUTPUT_SCHEMA,
  CODEX_TRIAGE_OUTPUT_SCHEMA,
  LABEL_CATALOG,
  LOST_TURN_NOTICE,
  NEEDS_ATTENTION_LABEL,
  appendMissingQuestions,
  buildBulgasariTaskPrompt,
  buildManualPrSignal,
  getEvictedLabelsForAdd,
  isProviderTransientError,
  validateAndNormalizeImplementResult,
  validateAndNormalizeTriageResult,
  validateLabelChange,
} from '../src/bulgasari/contracts.js';
import {
  createEmptyRepairStreaks,
  hasActionableFindings,
  parseIssueNumberFromManagedBranch,
  planAutoRepair,
  type PrFindingsSnapshot,
} from '../src/bulgasari/workflow-utils.js';
import { classifyPrDisposition } from '../src/core/readiness.js';
import { scanAddedBlobsForSecrets } from '../src/gateway/dlp.js';
import { runHardenedGit } from '../src/gateway/git-exec.js';
import { CODEX_PR_REVIEW_OUTPUT_SCHEMA } from '../src/harness/codex-runner.js';
import {
  allowlistedToolEnv,
  buildJanitorPruneRequest,
  isLostTurnRetry,
} from '../src/runtime/bulgasari-worker.js';
import { assertScopedStagingKey, sanitizeVisualArtifactPath } from '../src/runtime/control-worker.js';
import { isPrReconciliationMergeReady } from '../src/runtime/github-bulgasari.js';

const execFileAsync = promisify(execFile);

describe('Bulgasaribot Contracts & Decision Logic', () => {
  it('enforces LABEL_CATALOG allowlist, exclusive groups, and control-plane-only needs-attention', () => {
    expect(validateLabelChange(['repro:reproduced', 'bug'], [])).toBeNull();
    expect(validateLabelChange(['unknown-label'], [])).toContain('not in catalog');
    expect(validateLabelChange(['repro:reproduced', 'repro:blocked'], [])).toContain('same exclusive group');
    expect(validateLabelChange([NEEDS_ATTENTION_LABEL], [])).toContain('control-plane only');
    expect(validateLabelChange([NEEDS_ATTENTION_LABEL], [], { managed: true })).toBeNull();

    const current = new Set(['repro:not-reproduced', 'triage:needs-structural-change', 'bug']);
    expect(
      getEvictedLabelsForAdd(['repro:reproduced', 'triage:fix-direction-decided'], [], current).sort(),
    ).toEqual(['repro:not-reproduced', 'triage:needs-structural-change']);
    expect(Object.keys(LABEL_CATALOG)).toHaveLength(12);
  });

  it('validates TriageResult cross-field invariants, ## Questions auto-append, and private security_advisory lock', () => {
    const withQ = appendMissingQuestions('Analysis complete.', ['Which kernel version?']);
    expect(withQ).toContain('## Questions\n\n1. Which kernel version?');

    const secOk = validateAndNormalizeTriageResult({
      status: 'triaged',
      verdict: 'CONFIRMED_CURRENT',
      fault_domain: 'product',
      duplicate_of: null,
      labels: { add: [], remove: [] },
      comment: null,
      next_action: 'none',
      implementation_brief: null,
      questions: [],
      summary: 'Private advisory prepared.',
      blockers: [],
      security_advisory: {
        summary: 'Token leak',
        description: 'Reproduction inside private advisory',
        severity: 'high',
        cwe_ids: ['CWE-200'],
        vulnerabilities: [
          { ecosystem: 'go', package: 'homelab', vulnerable_version_range: '<1.2.0', patched_versions: null },
        ],
      },
    });
    expect(secOk.security_advisory?.severity).toBe('high');

    expect(() =>
      validateAndNormalizeTriageResult({
        status: 'triaged',
        verdict: 'CONFIRMED_CURRENT',
        fault_domain: 'product',
        duplicate_of: null,
        labels: { add: ['bug'], remove: [] },
        comment: 'Public leak!',
        next_action: 'none',
        implementation_brief: null,
        questions: [],
        summary: 'bad',
        blockers: [],
        security_advisory: {
          summary: 'Leak',
          description: 'desc',
          severity: 'high',
          cwe_ids: [],
          vulnerabilities: [
            { ecosystem: 'other', package: 'x', vulnerable_version_range: null, patched_versions: null },
          ],
        },
      }),
    ).toThrow(/security_advisory requires/);
  });

  it('validates ImplementResult Fixes #N, exit-0 local_checks, and relative visual manifest', () => {
    const valid = validateAndNormalizeImplementResult(
      {
        status: 'ready',
        pr: { title: 'fix: guard edge case', body: 'Fixes #42\n\nAll tests pass.' },
        issue_comment: null,
        questions: [],
        summary: 'Ready',
        blockers: [],
        local_checks: [{ command: 'cargo test', exit_code: 0 }],
        visual_evidence_manifest: 'artifacts/visual-manifest.json',
      },
      42,
    );
    expect(valid.visual_evidence_manifest).toBe('artifacts/visual-manifest.json');

    expect(() =>
      validateAndNormalizeImplementResult(
        {
          status: 'ready',
          pr: { title: 'fix', body: 'Fixes #99' },
          issue_comment: null,
          questions: [],
          summary: 's',
          blockers: [],
          local_checks: [{ command: 'cargo test', exit_code: 0 }],
          visual_evidence_manifest: null,
        },
        42,
      ),
    ).toThrow(/Fixes #42/);

    expect(() =>
      validateAndNormalizeImplementResult(
        {
          status: 'ready',
          pr: { title: 'fix', body: 'Fixes #42' },
          issue_comment: null,
          questions: [],
          summary: 's',
          blockers: [],
          local_checks: [{ command: 'cargo test', exit_code: 1 }],
          visual_evidence_manifest: null,
        },
        42,
      ),
    ).toThrow(/exit 0/);

    expect(() =>
      validateAndNormalizeImplementResult(
        {
          status: 'ready',
          pr: { title: 'fix', body: 'Fixes #42' },
          issue_comment: null,
          questions: [],
          summary: 's',
          blockers: [],
          local_checks: [{ command: 'cargo test', exit_code: 0 }],
          visual_evidence_manifest: '../escape.json',
        },
        42,
      ),
    ).toThrow(/confined/);
  });

  it('parses managed branch prefixes, builds manual repair signals without auto-merge, and enforces triage blocked invariants', () => {
    expect(parseIssueNumberFromManagedBranch('hapi-issue-135')).toBeNull();
    expect(parseIssueNumberFromManagedBranch('bulgasaribot/issue-42')).toBe(42);
    expect(parseIssueNumberFromManagedBranch('feature/other')).toBeNull();

    const sig = buildManualPrSignal({
      id: 1,
      author: 'isac322',
      actorTrusted: true,
      body: '@bulgasaribot please fix lint',
      kind: 'issue_comment',
    });
    expect(sig).toEqual({
      id: 1,
      author: 'isac322',
      actorTrusted: true,
      body: '@bulgasaribot please fix lint',
      kind: 'issue_comment',
      path: null,
      line: null,
      reviewState: null,
    });

    expect(() =>
      validateAndNormalizeTriageResult({
        status: 'blocked',
        verdict: 'INCONCLUSIVE',
        fault_domain: 'environment',
        duplicate_of: null,
        labels: { add: [], remove: [] },
        comment: 'Must be null when blocked',
        next_action: 'none',
        implementation_brief: null,
        questions: [],
        summary: 'Blocked on missing access',
        blockers: ['Missing cluster kubeconfig'],
        security_advisory: null,
      }),
    ).toThrow(/blocked triage requires comment null/);

    expect(() =>
      validateAndNormalizeTriageResult({
        status: 'triaged',
        verdict: 'INCONCLUSIVE',
        fault_domain: 'environment',
        duplicate_of: null,
        labels: { add: [], remove: [] },
        comment: 'All done',
        next_action: 'none',
        implementation_brief: null,
        questions: [],
        summary: 'Done',
        blockers: ['stale blocker'],
        security_advisory: null,
      }),
    ).toThrow(/blockers must be empty when status is triaged/);
  });

  it('enforces 3-layer repair loop-breaker without letting passing checks clear review streak', () => {
    let streaks = createEmptyRepairStreaks();
    const reviewFindings: PrFindingsSnapshot = {
      behind: false,
      conflicts: false,
      failedChecks: [],
      changeRequests: [{ author: 'haechibot[bot]', reviewId: 1, commitId: 'h1', body: 'bug' }],
      reviewThreads: [],
    };
    const bothFindings: PrFindingsSnapshot = {
      ...reviewFindings,
      failedChecks: [{ name: 'ci/test', conclusionOrState: 'FAILURE' }],
    };

    // 1st repair: review+checks fail
    const r1 = planAutoRepair(streaks, bothFindings, false, 1_000_000);
    expect(r1.kind).toBe('queue');
    if (r1.kind !== 'queue') throw new Error('expected queue');
    streaks = r1.streaks;
    expect(streaks.review).toBe(1);
    expect(streaks.checks).toBe(1);

    // 2nd repair: checks pass, only review fails -> checks resets to 0, review increments to 2!
    const r2 = planAutoRepair(streaks, reviewFindings, false, 1_060_000);
    expect(r2.kind).toBe('queue');
    if (r2.kind !== 'queue') throw new Error('expected queue');
    streaks = r2.streaks;
    expect(streaks.checks).toBe(0);
    expect(streaks.review).toBe(2);

    // 3rd repair hits MAX=3
    const r3 = planAutoRepair(streaks, reviewFindings, false, 1_120_000);
    expect(r3.kind).toBe('queue');
    if (r3.kind !== 'queue') throw new Error('expected queue');
    streaks = r3.streaks;
    expect(streaks.review).toBe(3);

    // 4th triggers cooling stage 1 (1h) even before stopping
    const r4 = planAutoRepair(streaks, reviewFindings, false, 1_180_000);
    expect(r4.kind).toBe('start_cooling');
  });

  it('detects provider transient errors accurately while keeping content_filter non-retryable', () => {
    expect(isProviderTransientError('Codex turn failed: exceeded retry limit, last status: 429')).toBe(
      true,
    );
    expect(isProviderTransientError('Codex stream error: stream disconnected before completion: EOF')).toBe(
      true,
    );
    expect(
      isProviderTransientError(
        'Codex stream error: stream disconnected before completion: Incomplete response returned, reason: content_filter',
      ),
    ).toBe(false);
  });

  it('enforces staging S3 scope, visual artifact path confinement, and strict janitor prune-request schema', () => {
    expect(() =>
      assertScopedStagingKey('staging/isac322/cc-lb/issue-12/run-1/changes.bundle', 'isac322/cc-lb', 12, '/changes.bundle'),
    ).not.toThrow();
    expect(() =>
      assertScopedStagingKey('staging/isac322/cc-lb/issue-99/run-1/changes.bundle', 'isac322/cc-lb', 12, '/changes.bundle'),
    ).toThrow();
    expect(() =>
      assertScopedStagingKey('staging/isac322/cc-lb/issue-12/../issue-99/changes.bundle', 'isac322/cc-lb', 12, '/changes.bundle'),
    ).toThrow();

    expect(sanitizeVisualArtifactPath('/tmp/work', 'after-1.png')).toMatch(/^\/tmp\/work\/[0-9a-f-]+-after-1\.png$/);
    expect(() => sanitizeVisualArtifactPath('/tmp/work', '../escape')).toThrow();
    expect(() => sanitizeVisualArtifactPath('/tmp/work', 'sub/file')).toThrow();
    expect(() => sanitizeVisualArtifactPath('/tmp/work', '..')).toThrow();

    const pruneReq = buildJanitorPruneRequest(1_700_000_000);
    expect(pruneReq).toEqual({
      requested_at: 1_700_000_000,
      lease_until: 1_700_001_200,
    });
    expect(Object.keys(pruneReq).sort()).toEqual(['lease_until', 'requested_at']);
  });

  it('rejects file transport by default in runHardenedGit while permitting verified bundle fetch via allowFileProtocol', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'bulgasari-bundle-test-'));
    try {
      const srcRepo = path.join(tmp, 'src');
      const mirrorRepo = path.join(tmp, 'mirror.git');
      const bundlePath = path.join(tmp, 'changes.bundle');
      await fs.mkdir(srcRepo, { recursive: true });
      await execFileAsync('git', ['init', '-b', 'main', srcRepo]);
      await execFileAsync('git', ['-C', srcRepo, 'config', 'user.name', 'Test']);
      await execFileAsync('git', ['-C', srcRepo, 'config', 'user.email', 'test@example.com']);
      await fs.writeFile(path.join(srcRepo, 'hello.txt'), 'world\n');
      await execFileAsync('git', ['-C', srcRepo, 'add', 'hello.txt']);
      await execFileAsync('git', ['-C', srcRepo, 'commit', '--no-gpg-sign', '-m', 'init']);
      await execFileAsync('git', ['-C', srcRepo, 'checkout', '-b', 'bulgasaribot/issue-7']);
      await fs.writeFile(path.join(srcRepo, 'fix.txt'), 'ok\n');
      await execFileAsync('git', ['-C', srcRepo, 'add', 'fix.txt']);
      await execFileAsync('git', ['-C', srcRepo, 'commit', '--no-gpg-sign', '-m', 'fix']);
      await execFileAsync('git', ['-C', srcRepo, 'bundle', 'create', bundlePath, 'main..bulgasaribot/issue-7']);

      await execFileAsync('git', ['clone', '--bare', srcRepo, mirrorRepo]);

      const blocked = await runHardenedGit({
        args: ['--git-dir', mirrorRepo, 'fetch', bundlePath, '+refs/heads/bulgasaribot/issue-7:refs/heads/bulgasaribot/issue-7'],
      });
      expect(blocked.code).not.toBe(0);
      expect(blocked.stderr).toContain("transport 'file' not allowed");

      const allowed = await runHardenedGit({
        args: ['--git-dir', mirrorRepo, 'fetch', bundlePath, '+refs/heads/bulgasaribot/issue-7:refs/heads/bulgasaribot/issue-7'],
        allowFileProtocol: true,
      });
      expect(allowed.code).toBe(0);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('wires lostTurnRetry on Temporal retry attempts and injects LOST_TURN_NOTICE', () => {
    expect(isLostTurnRetry(undefined, 1)).toBe(false);
    expect(isLostTurnRetry(false, 1)).toBe(false);
    expect(isLostTurnRetry(false, 2)).toBe(true);
    expect(isLostTurnRetry(true, 1)).toBe(true);

    const promptRetry = buildBulgasariTaskPrompt({
      runId: 'run-2',
      repo: 'isac322/cc-lb',
      issueNumber: 7,
      defaultBranch: 'main',
      mode: 'implement',
      title: 'Title',
      body: 'Body',
      actor: 'isac322',
      actorTrusted: true,
      visualPaths: [],
      lostTurnRetry: isLostTurnRetry(undefined, 2),
    });
    expect(promptRetry).toContain(LOST_TURN_NOTICE);

    const promptFirst = buildBulgasariTaskPrompt({
      runId: 'run-1',
      repo: 'isac322/cc-lb',
      issueNumber: 7,
      defaultBranch: 'main',
      mode: 'implement',
      title: 'Title',
      body: 'Body',
      actor: 'isac322',
      actorTrusted: true,
      visualPaths: [],
      lostTurnRetry: isLostTurnRetry(undefined, 1),
    });
    expect(promptFirst).not.toContain(LOST_TURN_NOTICE);
  });

  it('rejects outgoing git blobs or commit messages containing secret patterns', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'bulgasari-secret-scan-'));
    const secretValue = 'ghp_exampleSecretToken1234567890abcdef';
    try {
      const repoDir = path.join(tmp, 'repo');
      await fs.mkdir(repoDir, { recursive: true });
      await execFileAsync('git', ['init', '-b', 'main', repoDir]);
      await execFileAsync('git', ['-C', repoDir, 'config', 'user.name', 'Test']);
      await execFileAsync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com']);
      await fs.writeFile(path.join(repoDir, 'clean.txt'), 'ok\n');
      await execFileAsync('git', ['-C', repoDir, 'add', 'clean.txt']);
      await execFileAsync('git', ['-C', repoDir, 'commit', '--no-gpg-sign', '-m', 'init']);
      const baseSha = (await execFileAsync('git', ['-C', repoDir, 'rev-parse', 'HEAD'])).stdout.trim();

      await fs.writeFile(path.join(repoDir, 'leak.txt'), `leaked=${secretValue}\n`);
      await execFileAsync('git', ['-C', repoDir, 'add', 'leak.txt']);
      await execFileAsync('git', ['-C', repoDir, 'commit', '--no-gpg-sign', '-m', 'leak']);
      const headSha = (await execFileAsync('git', ['-C', repoDir, 'rev-parse', 'HEAD'])).stdout.trim();

      await expect(
        scanAddedBlobsForSecrets({
          mirrorDir: path.join(repoDir, '.git'),
          baseSha,
          headSha,
        }),
      ).rejects.toThrow(/Secret pattern detected in outgoing git blob/);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('requires CLEAN state with zero failed checks, change requests, or open threads for PR merge readiness', () => {
    const base = {
      known: true,
      state: 'OPEN',
      draft: false,
      mergeable: 'MERGEABLE',
      mergeState: 'CLEAN',
      checksPending: false,
      failedCheckCount: 0,
      reviewStatusFailed: false,
      changeRequestCount: 0,
      reviewThreadCount: 0,
    };
    expect(isPrReconciliationMergeReady(base)).toBe(true);
    expect(isPrReconciliationMergeReady({ ...base, mergeState: 'UNSTABLE', failedCheckCount: 1 })).toBe(false);
    expect(isPrReconciliationMergeReady({ ...base, mergeState: 'UNSTABLE', reviewStatusFailed: true })).toBe(false);
    expect(isPrReconciliationMergeReady({ ...base, mergeState: 'CLEAN', changeRequestCount: 1 })).toBe(false);
    expect(isPrReconciliationMergeReady({ ...base, mergeState: 'CLEAN', reviewThreadCount: 1 })).toBe(false);
    expect(isPrReconciliationMergeReady({ ...base, mergeState: 'CLEAN', reviewStatusFailed: true })).toBe(false);
    expect(isPrReconciliationMergeReady({ ...base, mergeState: 'CLEAN', checksPending: true })).toBe(false);
    expect(isPrReconciliationMergeReady({ ...base, mergeState: 'HAS_HOOKS' })).toBe(false);
    expect(isPrReconciliationMergeReady({ ...base, reviewStatusState: 'SUCCESS' })).toBe(true);
    expect(isPrReconciliationMergeReady({ ...base, reviewStatusState: 'MISSING' })).toBe(false);
    expect(isPrReconciliationMergeReady({ ...base, reviewStatusState: 'PENDING' })).toBe(false);
    expect(isPrReconciliationMergeReady({ ...base, reviewStatusState: 'FAILURE' })).toBe(false);
  });

  it('classifies PR readiness dispositions including unresolved COMMENT inline threads and awaiting haechi review', () => {
    const emptyFindings: PrFindingsSnapshot = {
      behind: false,
      conflicts: false,
      failedChecks: [],
      changeRequests: [],
      reviewThreads: [],
    };
    const baseSnapshot = {
      prNumber: 42,
      state: 'OPEN' as const,
      draft: false,
      known: true,
      ready: true,
      checksPending: false,
      mergeable: 'MERGEABLE',
      mergeState: 'CLEAN',
      reviewStatusState: 'SUCCESS' as const,
      reviewStatusFailed: false,
      expectsHaechiReview: true,
      headSha: 'a'.repeat(40),
      findings: emptyFindings,
    };

    expect(classifyPrDisposition(baseSnapshot, null)).toEqual({
      kind: 'merge_ready',
      headSha: 'a'.repeat(40),
    });
    expect(
      classifyPrDisposition({ ...baseSnapshot, ready: false, reviewStatusState: 'PENDING' }, null),
    ).toEqual({
      kind: 'awaiting_haechi_review',
      state: 'PENDING',
    });

    const withHumanInlineThread: PrFindingsSnapshot = {
      ...emptyFindings,
      reviewThreads: [
        {
          id: 'PRRT_human_1',
          path: 'src/index.ts',
          line: 10,
          comments: [{ author: 'isac322', body: 'Handle empty array here.' }],
        },
      ],
    };
    expect(hasActionableFindings(withHumanInlineThread)).toBe(true);
    expect(
      classifyPrDisposition({ ...baseSnapshot, ready: false, findings: withHumanInlineThread }, null),
    ).toEqual({
      kind: 'needs_repair',
      cause: 'review',
      findings: withHumanInlineThread,
    });
  });

  it('strips OpenAI Structured Outputs unsupported keys and enforces strict object requirements on all Codex schemas', () => {
    const forbidden = new Set([
      '$schema',
      'minimum',
      'maximum',
      'exclusiveMinimum',
      'exclusiveMaximum',
      'minLength',
      'maxLength',
      'minItems',
      'maxItems',
      'multipleOf',
      'uniqueItems',
      'pattern',
      'format',
      'default',
    ]);

    const collectViolations = (name: string, node: unknown, nodePath = name): string[] => {
      if (Array.isArray(node)) {
        return node.flatMap((item, idx) => collectViolations(name, item, `${nodePath}[${idx}]`));
      }
      if (!node || typeof node !== 'object') {
        return [];
      }
      const record = node as Record<string, unknown>;
      const violations: string[] = [];
      for (const [key, value] of Object.entries(record)) {
        if (forbidden.has(key)) {
          violations.push(`${nodePath}.${key}`);
        }
        violations.push(...collectViolations(name, value, `${nodePath}.${key}`));
      }
      if (record.type === 'object' && record.properties && typeof record.properties === 'object') {
        const propKeys = Object.keys(record.properties as Record<string, unknown>);
        const requiredKeys = Array.isArray(record.required)
          ? new Set(record.required as string[])
          : new Set<string>();
        for (const propKey of propKeys) {
          if (!requiredKeys.has(propKey)) {
            violations.push(`${nodePath} missing required:${propKey}`);
          }
        }
        if (record.additionalProperties !== false) {
          violations.push(`${nodePath} additionalProperties !== false`);
        }
      }
      return violations;
    };

    expect([
      ...collectViolations('CODEX_TRIAGE_OUTPUT_SCHEMA', CODEX_TRIAGE_OUTPUT_SCHEMA),
      ...collectViolations('CODEX_IMPLEMENT_OUTPUT_SCHEMA', CODEX_IMPLEMENT_OUTPUT_SCHEMA),
      ...collectViolations('CODEX_PR_REVIEW_OUTPUT_SCHEMA', CODEX_PR_REVIEW_OUTPUT_SCHEMA),
    ]).toEqual([]);
  });

  it('allowlistedToolEnv preserves DOCKER_HOST and CODEGRAPH_NO_DOWNLOAD while stripping secrets', () => {
    const oldDockerHost = process.env.DOCKER_HOST;
    const oldNoDownload = process.env.CODEGRAPH_NO_DOWNLOAD;
    const oldModelKey = process.env.MODEL_API_KEY;
    const oldGhToken = process.env.GITHUB_TOKEN;
    try {
      process.env.DOCKER_HOST = 'unix:///run/issue-agent-docker/docker.sock';
      delete process.env.CODEGRAPH_NO_DOWNLOAD;
      process.env.MODEL_API_KEY = 'secret-model-key';
      process.env.GITHUB_TOKEN = 'ghp_secret_token';

      const env = allowlistedToolEnv();
      expect(env.DOCKER_HOST).toBe('unix:///run/issue-agent-docker/docker.sock');
      expect(env.CODEGRAPH_NO_DOWNLOAD).toBe('1');
      expect(env.MODEL_API_KEY).toBeUndefined();
      expect(env.GITHUB_TOKEN).toBeUndefined();
    } finally {
      if (oldDockerHost === undefined) delete process.env.DOCKER_HOST;
      else process.env.DOCKER_HOST = oldDockerHost;
      if (oldNoDownload === undefined) delete process.env.CODEGRAPH_NO_DOWNLOAD;
      else process.env.CODEGRAPH_NO_DOWNLOAD = oldNoDownload;
      if (oldModelKey === undefined) delete process.env.MODEL_API_KEY;
      else process.env.MODEL_API_KEY = oldModelKey;
      if (oldGhToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = oldGhToken;
    }
  });
});
