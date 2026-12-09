import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  MAX_TRACKED_MENTION_IDS,
  applyCarryoverPublished,
  applyClosedSignal,
  applyDraftSignal,
  applyInternalRereviewSignal,
  applyMentionSignal,
  applyReviewError,
  applyReviewPublished,
  applySynchronizeSignal,
  buildCarryoverIdempotencyKey,
  buildReviewContinueAsNewInput,
  buildReviewIdempotencyKey,
  createInitialReviewMachine,
  handleInterruptOrRequeue,
  mergeMentions,
  planReviewTurn,
  recordMentionIdLru,
  selectEligiblePreviousPatchIds,
} from '../src/core/review-machine.js';
import {
  CHECKS_PENDING_POLL_MS,
  MAX_QUEUED_SIGNALS,
  OPEN_PR_IDLE_SWEEP_MS,
  POST_PUSH_PENDING_POLL_MS,
  POST_PUSH_POLL_WINDOW_MS,
  buildIssueContinueAsNewInput,
  buildSyntheticRetryComment,
  computeMonitoringPollTimeoutMs,
  computeRepairFingerprint,
  createInitialIssueState,
  decideRepairExecution,
  enqueueBounded,
  isInImplementationPhase,
  planAttentionAction,
  shouldRunInitialTriage,
  shouldWakeIssueWorkflow,
} from '../src/core/issue-machine.js';
import {
  type ManualPrSignal,
  type PrFindingsSnapshot,
  createEmptyRepairStreaks,
} from '../src/bulgasari/workflow-utils.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function sampleFindings(overrides: Partial<PrFindingsSnapshot> = {}): PrFindingsSnapshot {
  return {
    behind: false,
    conflicts: false,
    failedChecks: [],
    changeRequests: [],
    reviewThreads: [],
    ...overrides,
  };
}

function sampleManual(overrides: Partial<ManualPrSignal> = {}): ManualPrSignal {
  return {
    id: 42,
    author: 'isac322',
    actorTrusted: true,
    body: '@bulgasaribot fix lint',
    kind: 'issue_comment',
    path: null,
    line: null,
    reviewState: null,
    ...overrides,
  };
}

describe('src/core purity guarantees', () => {
  it('contains zero Temporal SDK, Node built-in imports, or Date.now() calls', async () => {
    const coreFiles = ['readiness.ts', 'review-machine.ts', 'issue-machine.ts'];
    for (const file of coreFiles) {
      const source = await fs.readFile(path.join(REPO_ROOT, 'src/core', file), 'utf8');
      expect(source, `${file} must not import @temporalio/*`).not.toContain('@temporalio/');
      expect(source, `${file} must not import node:*`).not.toContain('node:');
      expect(source, `${file} must not call Date.now(`).not.toContain('Date.now(');
    }
  });
});

describe('review-machine pure state transitions', () => {
  it('initializes fresh and Continue-As-New review machine states', () => {
    const fresh = createInitialReviewMachine({
      repo: 'isac322/homelab',
      prNumber: 12,
      baseSha: 'base-1',
      headSha: 'head-1',
    });
    expect(fresh.state.status).toBe('debouncing');
    expect(fresh.state.round).toBe(1);
    expect(fresh.pendingSync).toEqual({ headSha: 'head-1', baseSha: 'base-1' });
    expect(fresh.pendingMentions).toEqual([]);
    expect(fresh.processedMentionIds.size).toBe(0);

    const carried = createInitialReviewMachine({
      repo: 'isac322/homelab',
      prNumber: 12,
      baseSha: 'base-2',
      headSha: 'head-2',
      round: 4,
      lastReviewedSha: 'head-1',
      lastPatchIds: ['p1'],
      lastVerdictEvent: 'APPROVE',
      ownerNotified: true,
      publishedCount: 3,
      carryoverSkippedCount: 1,
      cancelledRunsCount: 2,
      isContinueAsNew: true,
      initialPendingSync: null,
      initialPendingMentions: [{ commentId: 9, author: 'isac322', body: 'hi' }],
      initialProcessedMentionIds: [7, 8],
    });
    expect(carried.state.status).toBe('idle');
    expect(carried.state.round).toBe(4);
    expect(carried.pendingSync).toBeNull();
    expect(carried.pendingMentions).toHaveLength(1);
    expect([...carried.processedMentionIds]).toEqual([7, 8]);
  });

  it('deduplicates GitHub comment IDs and internal rereview tuples in mergeMentions', () => {
    const merged = mergeMentions(
      [
        { commentId: 10, author: 'a', body: 'first' },
        { commentId: 0, author: 'bulgasaribot[bot]', body: 'rereview', targetHeadSha: 'sha-1' },
      ],
      [
        { commentId: 10, author: 'a', body: 'duplicate id' },
        { commentId: 11, author: 'b', body: 'second' },
        { commentId: 0, author: 'bulgasaribot[bot]', body: 'rereview', targetHeadSha: 'sha-1' },
        { commentId: 0, author: 'bulgasaribot[bot]', body: 'rereview', targetHeadSha: 'sha-2' },
      ],
    );
    expect(merged).toEqual([
      { commentId: 10, author: 'a', body: 'first' },
      { commentId: 0, author: 'bulgasaribot[bot]', body: 'rereview', targetHeadSha: 'sha-1' },
      { commentId: 11, author: 'b', body: 'second' },
      { commentId: 0, author: 'bulgasaribot[bot]', body: 'rereview', targetHeadSha: 'sha-2' },
    ]);
  });

  it('evicts the oldest tracked mention ID beyond MAX_TRACKED_MENTION_IDS and refreshes LRU order', () => {
    const cache = new Set<number>();
    for (let i = 1; i <= MAX_TRACKED_MENTION_IDS; i += 1) {
      recordMentionIdLru(cache, i);
    }
    expect(cache.size).toBe(MAX_TRACKED_MENTION_IDS);

    // Refresh ID 1 so ID 2 becomes oldest.
    recordMentionIdLru(cache, 1);
    recordMentionIdLru(cache, MAX_TRACKED_MENTION_IDS + 1);
    // Ignore non-positive IDs.
    recordMentionIdLru(cache, 0);
    recordMentionIdLru(cache, -5);

    expect(cache.size).toBe(MAX_TRACKED_MENTION_IDS);
    expect(cache.has(1)).toBe(true);
    expect(cache.has(2)).toBe(false);
    expect(cache.has(MAX_TRACKED_MENTION_IDS + 1)).toBe(true);
  });

  it('handles closed, draft, synchronize, mention, and internalRereview signals cleanly', () => {
    const machine = createInitialReviewMachine({
      repo: 'isac322/homelab',
      prNumber: 1,
      baseSha: 'b1',
      headSha: 'h1',
    });

    const draftFx = applyDraftSignal(machine, true);
    expect(draftFx.shouldCancelScope).toBe(true);
    expect(machine.isDraft).toBe(true);
    expect(machine.pendingSync).toBeNull();
    expect(machine.pendingMentions).toEqual([]);
    expect(machine.state.cancelledRunsCount).toBe(1);

    const syncFx = applySynchronizeSignal(machine, { baseSha: 'b2', headSha: 'h2' }, false);
    expect(syncFx.shouldCancelScope).toBe(false);
    expect(machine.isDraft).toBe(false);
    expect(machine.currentBaseSha).toBe('b2');
    expect(machine.state.currentHeadSha).toBe('h2');
    expect(machine.pendingSync).toEqual({ baseSha: 'b2', headSha: 'h2' });

    const mentionFx = applyMentionSignal(
      machine,
      { commentId: 5, author: 'isac322', body: '@haechibot check', targetHeadSha: 'h3' },
      true,
    );
    expect(mentionFx.shouldCancelScope).toBe(true);
    expect(machine.pendingSync).toEqual({ baseSha: 'b2', headSha: 'h3' });
    expect(machine.state.cancelledRunsCount).toBe(2);

    const rereviewFx = applyInternalRereviewSignal(
      machine,
      { headSha: 'h4', reason: 'rebuttal' },
      false,
    );
    expect(rereviewFx.shouldCancelScope).toBe(false);
    expect(machine.pendingSync).toEqual({ baseSha: 'b2', headSha: 'h4' });
    expect(machine.pendingMentions).toHaveLength(2);

    const closedFx = applyClosedSignal(machine);
    expect(closedFx.shouldCancelScope).toBe(true);
    expect(machine.isClosed).toBe(true);
    expect(machine.state.status).toBe('closed');
    // Closing must not increment cancelledRunsCount.
    expect(machine.state.cancelledRunsCount).toBe(2);
  });

  it('plans turns: skips v2 duplicate SHAs, keeps v1 SHAs, and shortens mention-only debounce', () => {
    const v2Machine = createInitialReviewMachine({
      repo: 'isac322/homelab',
      prNumber: 7,
      baseSha: 'b1',
      headSha: 'h1',
      lastReviewedSha: 'h1',
      isContinueAsNew: true,
      initialPendingSync: { baseSha: 'b1', headSha: 'h1' },
      initialProcessedMentionIds: [99],
      initialPendingMentions: [{ commentId: 99, author: 'u', body: 'already processed' }],
    });
    const skipped = planReviewTurn(v2Machine, { useV2: true, normalDebounceMs: 20_000 });
    expect(skipped).toEqual({ kind: 'skip_duplicate' });
    expect(v2Machine.pendingSync).toBeNull();
    expect(v2Machine.pendingMentions).toEqual([]);

    const v1Machine = createInitialReviewMachine({
      repo: 'isac322/homelab',
      prNumber: 7,
      baseSha: 'b1',
      headSha: 'h1',
      lastReviewedSha: 'h1',
      isContinueAsNew: true,
      initialPendingSync: { baseSha: 'b1', headSha: 'h1' },
      initialProcessedMentionIds: [99],
      initialPendingMentions: [{ commentId: 99, author: 'u', body: 'replayed' }],
    });
    const v1Run = planReviewTurn(v1Machine, { useV2: false, normalDebounceMs: 20_000 });
    expect(v1Run).toMatchObject({
      kind: 'run',
      mentionOnly: true,
      delayMs: 1000,
    });

    const newHeadMachine = createInitialReviewMachine({
      repo: 'isac322/homelab',
      prNumber: 7,
      baseSha: 'b1',
      headSha: 'h2',
      lastReviewedSha: 'h1',
    });
    const normalRun = planReviewTurn(newHeadMachine, { useV2: true, normalDebounceMs: 20_000 });
    expect(normalRun).toMatchObject({
      kind: 'run',
      mentionOnly: false,
      delayMs: 20_000,
    });
  });

  it('handles interrupt requeuing, carryover patch selection, idempotency keys, and Continue-As-New state', () => {
    const machine = createInitialReviewMachine({
      repo: 'isac322/homelab',
      prNumber: 3,
      baseSha: 'b1',
      headSha: 'h1',
      lastPatchIds: ['pid-1'],
      lastVerdictEvent: 'APPROVE',
    });
    expect(planReviewTurn(machine, { useV2: true, normalDebounceMs: 1000 }).kind).toBe('run');
    const m1 = [{ commentId: 12, author: 'a', body: 'check' }];
    expect(handleInterruptOrRequeue(machine, m1)).toBe('none');
    expect(handleInterruptOrRequeue(machine, m1, true)).toBe('requeued');
    expect(machine.pendingMentions).toEqual(m1);

    const draftMachine = createInitialReviewMachine({
      repo: 'isac322/homelab',
      prNumber: 3,
      baseSha: 'b1',
      headSha: 'h1',
    });
    applyDraftSignal(draftMachine, false);
    expect(handleInterruptOrRequeue(draftMachine, m1, true)).toBe('draft');
    expect(draftMachine.pendingMentions).toEqual([]);
    expect(draftMachine.pendingSync).toBeNull();

    applyClosedSignal(draftMachine);
    expect(handleInterruptOrRequeue(draftMachine, m1, true)).toBe('closed');

    expect(selectEligiblePreviousPatchIds(m1, 'APPROVE', ['pid-1'])).toEqual([]);
    expect(selectEligiblePreviousPatchIds([], 'REQUEST_CHANGES', ['pid-1'])).toEqual([]);
    expect(selectEligiblePreviousPatchIds([], 'APPROVE', ['pid-1'])).toEqual(['pid-1']);

    expect(buildCarryoverIdempotencyKey('isac322/homelab', 3, 'h1', 2)).toBe(
      'isac322/homelab#3@h1:carryover-r2',
    );
    expect(
      buildReviewIdempotencyKey({
        repo: 'isac322/homelab',
        prNumber: 3,
        headSha: 'h1',
        round: 2,
        useV2: false,
        targetMentions: m1,
      }),
    ).toBe('isac322/homelab#3@h1:r2');
    expect(
      buildReviewIdempotencyKey({
        repo: 'isac322/homelab',
        prNumber: 3,
        headSha: 'h1',
        round: 2,
        useV2: true,
        targetMentions: [],
      }),
    ).toBe('isac322/homelab#3@h1:r2');
    expect(
      buildReviewIdempotencyKey({
        repo: 'isac322/homelab',
        prNumber: 3,
        headSha: 'h1',
        round: 2,
        useV2: true,
        targetMentions: [
          { commentId: 20, author: 'a', body: 'two' },
          { commentId: 5, author: 'b', body: 'one' },
        ],
      }),
    ).toBe('isac322/homelab#3@h1:r2:m5,20');

    applyCarryoverPublished(machine, { headSha: 'h2', publishedAt: '2026-12-09T00:00:00Z' });
    expect(machine.state.publishedCount).toBe(1);
    expect(machine.state.carryoverSkippedCount).toBe(1);
    expect(machine.state.lastReviewedSha).toBe('h2');

    applyReviewPublished(machine, {
      headSha: 'h3',
      publishedAt: '2026-12-09T01:00:00Z',
      verdictEvent: 'REQUEST_CHANGES',
      escalateToOwner: true,
      currentPatchIds: ['pid-2'],
      targetMentions: m1,
      useV2: true,
    });
    expect(machine.state.round).toBe(2);
    expect(machine.state.ownerNotified).toBe(true);
    expect(machine.lastPatchIds).toEqual(['pid-2']);
    expect(machine.processedMentionIds.has(12)).toBe(true);

    applyReviewError(machine, new Error('x'.repeat(350)));
    expect(machine.state.status).toBe('error');
    expect(machine.state.lastError).toHaveLength(300);

    const canInput = buildReviewContinueAsNewInput(
      { repo: 'isac322/homelab', prNumber: 3, baseSha: 'b1', headSha: 'h1' },
      machine,
    );
    expect(canInput.isContinueAsNew).toBe(true);
    expect(canInput.headSha).toBe('h1');
    expect(canInput.round).toBe(2);
    expect(canInput.initialProcessedMentionIds).toEqual([12]);
  });
});

describe('issue-machine pure state transitions', () => {
  it('initializes state and enforces bounded queues', () => {
    const state = createInitialIssueState({
      repo: 'isac322/homelab',
      issueNumber: 55,
      defaultBranch: 'master',
      title: 'Fix bug',
      body: 'Details',
      actor: 'isac322',
      actorTrusted: true,
      projectOwner: 'isac322',
    });
    expect(state.phase).toBe('triage');
    expect(state.branchName).toBe('bulgasaribot/issue-55');

    const carriedIssueState = createInitialIssueState({
      repo: 'isac322/homelab',
      issueNumber: 56,
      defaultBranch: 'main',
      title: 'T',
      body: 'B',
      actor: 'isac322',
      actorTrusted: true,
      projectOwner: 'isac322',
      isContinueAsNew: true,
      phase: 'monitoring',
      prNumber: 101,
      branchName: 'custom/branch',
      headSha: 'deadbeef',
      notifiedHead: 'deadbeef',
      repairStreaks: { ...createEmptyRepairStreaks(), review: 2 },
      securityAdvisoryLocked: true,
      codexThreadId: 'thread-9',
      codexTurnCount: 4,
      attentionState: { active: true, reason: 'blocked', stage: 'pr_repair' },
      lastSummary: 'summary',
    });
    expect(carriedIssueState).toEqual({
      repo: 'isac322/homelab',
      issueNumber: 56,
      phase: 'monitoring',
      prNumber: 101,
      branchName: 'custom/branch',
      headSha: 'deadbeef',
      notifiedHead: 'deadbeef',
      repairStreaks: { ...createEmptyRepairStreaks(), review: 2 },
      securityAdvisoryLocked: true,
      codexThreadId: 'thread-9',
      codexTurnCount: 4,
      attentionState: { active: true, reason: 'blocked', stage: 'pr_repair' },
      lastSummary: 'summary',
    });

    const queue: number[] = [];
    for (let i = 0; i < MAX_QUEUED_SIGNALS + 10; i += 1) {
      const ok = enqueueBounded(queue, i);
      expect(ok).toBe(i < MAX_QUEUED_SIGNALS);
    }
    expect(queue).toHaveLength(MAX_QUEUED_SIGNALS);
  });

  it('classifies implementation phase and initial triage eligibility consistently', () => {
    expect(isInImplementationPhase({ phase: 'triage', prNumber: undefined })).toBe(false);
    expect(isInImplementationPhase({ phase: 'triaged', prNumber: undefined })).toBe(false);
    expect(isInImplementationPhase({ phase: 'triage', prNumber: 10 })).toBe(true);
    expect(isInImplementationPhase({ phase: 'implementing', prNumber: undefined })).toBe(true);
    expect(isInImplementationPhase({ phase: 'monitoring', prNumber: undefined })).toBe(true);
    expect(isInImplementationPhase({ phase: 'pr_repair', prNumber: undefined })).toBe(true);

    expect(
      shouldRunInitialTriage({
        isContinueAsNew: false,
        triggerKind: 'issue_opened',
        phase: 'triage',
        isClosed: false,
      }),
    ).toBe(true);
    expect(
      shouldRunInitialTriage({
        isContinueAsNew: true,
        triggerKind: 'issue_opened',
        phase: 'triage',
        isClosed: false,
      }),
    ).toBe(false);
    expect(
      shouldRunInitialTriage({
        isContinueAsNew: false,
        triggerKind: 'issue_comment',
        phase: 'triage',
        isClosed: false,
      }),
    ).toBe(false);
    expect(
      shouldRunInitialTriage({
        isContinueAsNew: false,
        triggerKind: 'pr_signal',
        phase: 'triage',
        isClosed: false,
      }),
    ).toBe(false);
  });

  it('plans dismiss and retry attention actions for PR and non-PR issues', () => {
    expect(
      planAttentionAction({ action: 'dismiss', hasPr: false, hasPendingComments: false }),
    ).toEqual({
      nextPhase: 'triaged',
      clearPendingManual: true,
      resetRepairStreaks: false,
      setPrDirty: false,
      enqueueSyntheticRetryComment: false,
    });
    expect(
      planAttentionAction({ action: 'dismiss', hasPr: true, hasPendingComments: false }),
    ).toEqual({
      nextPhase: 'monitoring',
      clearPendingManual: true,
      resetRepairStreaks: false,
      setPrDirty: false,
      enqueueSyntheticRetryComment: false,
    });
    expect(
      planAttentionAction({ action: 'retry', hasPr: true, hasPendingComments: true }),
    ).toEqual({
      nextPhase: 'monitoring',
      clearPendingManual: false,
      resetRepairStreaks: true,
      setPrDirty: true,
      enqueueSyntheticRetryComment: false,
    });
    expect(
      planAttentionAction({ action: 'retry', hasPr: false, hasPendingComments: false }),
    ).toEqual({
      nextPhase: 'triage',
      clearPendingManual: false,
      resetRepairStreaks: false,
      setPrDirty: false,
      enqueueSyntheticRetryComment: true,
    });
    expect(
      planAttentionAction({ action: 'retry', hasPr: false, hasPendingComments: true }),
    ).toEqual({
      nextPhase: 'triage',
      clearPendingManual: false,
      resetRepairStreaks: false,
      setPrDirty: false,
      enqueueSyntheticRetryComment: false,
    });

    expect(
      buildSyntheticRetryComment({
        deliveryId: 'retry-1',
        projectOwner: 'isac322',
        title: 'Title',
      }),
    ).toEqual({
      deliveryId: 'retry-1',
      commentId: 0,
      author: 'isac322',
      actorTrusted: true,
      title: 'Title',
      body: 'Operator requested retry.',
    });
  });

  it('computes repair fingerprints and decides manual/auto repair execution', () => {
    const findings = sampleFindings({
      failedChecks: [{ name: 'test', conclusionOrState: 'FAILURE' }],
    });
    const fp1 = computeRepairFingerprint({
      headSha: 'h1',
      defaultSha: 'd1',
      cause: 'checks',
      findings,
      manualId: null,
    });
    const fpManual = computeRepairFingerprint({
      headSha: 'h1',
      defaultSha: 'd1',
      cause: 'review',
      findings,
      manualId: 42,
    });
    expect(fp1).not.toBe(fpManual);

    const autoRepair = decideRepairExecution({
      activeManual: null,
      repairStreaks: createEmptyRepairStreaks(),
      findings,
      fingerprint: fp1,
      nowMs: 1_000_000,
    });
    expect(autoRepair.kind).toBe('repair');
    if (autoRepair.kind !== 'repair') throw new Error('Expected repair');
    expect(autoRepair.streaks.checks).toBe(1);
    expect(autoRepair.streaks.attemptedFingerprint).toBe(fp1);

    const autoUnchanged = decideRepairExecution({
      activeManual: null,
      repairStreaks: autoRepair.streaks,
      findings,
      fingerprint: fp1,
      nowMs: 1_001_000,
    });
    expect(autoUnchanged).toEqual({ kind: 'noop' });

    const manual = sampleManual({ id: 42 });
    const manualRun = decideRepairExecution({
      activeManual: manual,
      repairStreaks: {
        ...autoRepair.streaks,
        stopped: 'window',
      },
      findings,
      fingerprint: fpManual,
      nowMs: 1_002_000,
    });
    expect(manualRun.kind).toBe('repair');
    if (manualRun.kind !== 'repair') throw new Error('Expected manual repair');
    expect(manualRun.streaks.stopped).toBeNull();
    expect(manualRun.streaks.checks).toBe(0);
    expect(manualRun.streaks.attemptedFingerprint).toBe(fpManual);

    const manualDuplicate = decideRepairExecution({
      activeManual: manual,
      repairStreaks: manualRun.streaks,
      findings,
      fingerprint: fpManual,
      nowMs: 1_003_000,
    });
    expect(manualDuplicate).toEqual({ kind: 'noop' });

    const startCooling = decideRepairExecution({
      activeManual: null,
      repairStreaks: {
        ...createEmptyRepairStreaks(),
        checks: 3,
        checkNames: ['test'],
      },
      findings,
      fingerprint: 'fp-cool',
      nowMs: 1_004_000,
    });
    expect(startCooling.kind).toBe('cooling');
    if (startCooling.kind !== 'cooling') throw new Error('Expected cooling');
    expect(startCooling.streaks.coolUntilMs).toBeGreaterThan(1_004_000);

    const stopWithReason = decideRepairExecution({
      activeManual: null,
      repairStreaks: {
        ...createEmptyRepairStreaks(),
        attemptsMs: Array.from({ length: 10 }, (_, idx) => 1_000_000 + idx),
      },
      findings,
      fingerprint: 'fp-stop-reason',
      nowMs: 1_005_000,
    });
    expect(stopWithReason.kind).toBe('stop');
    if (stopWithReason.kind !== 'stop') throw new Error('Expected stop with reason');
    expect(stopWithReason.reason).toContain('limit 10');
    expect(stopWithReason.streaks.stopped).toBe('window');
    expect(stopWithReason.streaks.attemptedFingerprint).toBe('fp-stop-reason');

    const alreadyStoppedChanged = decideRepairExecution({
      activeManual: null,
      repairStreaks: stopWithReason.streaks,
      findings,
      fingerprint: 'fp-stop-changed',
      nowMs: 1_006_000,
    });
    expect(alreadyStoppedChanged).toEqual({
      kind: 'stop',
      streaks: {
        ...stopWithReason.streaks,
        attemptedFingerprint: 'fp-stop-changed',
      },
      reason: null,
    });
  });

  it('evaluates wake predicates, monitoring poll timeouts, and Continue-As-New inputs', () => {
    expect(
      shouldWakeIssueWorkflow({
        isClosed: false,
        attentionActionRequested: null,
        phase: 'needs_attention',
        pendingCommentsCount: 3,
        pendingEditsCount: 1,
        prNumber: 9,
        pendingPrSignalsCount: 2,
        prDirty: true,
      }),
    ).toBe(false);
    expect(
      shouldWakeIssueWorkflow({
        isClosed: false,
        attentionActionRequested: 'retry',
        phase: 'needs_attention',
        pendingCommentsCount: 0,
        pendingEditsCount: 0,
        pendingPrSignalsCount: 0,
        prDirty: false,
      }),
    ).toBe(true);
    expect(
      shouldWakeIssueWorkflow({
        isClosed: false,
        attentionActionRequested: null,
        phase: 'monitoring',
        pendingCommentsCount: 0,
        pendingEditsCount: 0,
        prNumber: undefined,
        pendingPrSignalsCount: 1,
        prDirty: true,
      }),
    ).toBe(false);
    expect(
      shouldWakeIssueWorkflow({
        isClosed: false,
        attentionActionRequested: null,
        phase: 'monitoring',
        pendingCommentsCount: 0,
        pendingEditsCount: 0,
        prNumber: 9,
        pendingPrSignalsCount: 0,
        prDirty: true,
      }),
    ).toBe(true);

    const nowMs = 1_000_000;
    expect(
      computeMonitoringPollTimeoutMs({
        checksPending: true,
        lastPushAtMs: nowMs - 10_000,
        nowMs,
      }),
    ).toBe(POST_PUSH_PENDING_POLL_MS);
    expect(
      computeMonitoringPollTimeoutMs({
        checksPending: true,
        lastPushAtMs: nowMs - POST_PUSH_POLL_WINDOW_MS - 1,
        nowMs,
      }),
    ).toBe(CHECKS_PENDING_POLL_MS);
    expect(
      computeMonitoringPollTimeoutMs({
        checksPending: false,
        lastPushAtMs: 0,
        coolUntilMs: nowMs + 500,
        nowMs,
      }),
    ).toBe(1000);
    expect(
      computeMonitoringPollTimeoutMs({
        checksPending: false,
        lastPushAtMs: 0,
        coolUntilMs: nowMs + OPEN_PR_IDLE_SWEEP_MS * 2,
        nowMs,
      }),
    ).toBe(OPEN_PR_IDLE_SWEEP_MS);
    expect(
      computeMonitoringPollTimeoutMs({
        checksPending: false,
        lastPushAtMs: 0,
        nowMs,
      }),
    ).toBe(OPEN_PR_IDLE_SWEEP_MS);

    const state = createInitialIssueState({
      repo: 'isac322/homelab',
      issueNumber: 55,
      defaultBranch: 'master',
      title: 'Fix bug',
      body: 'Details',
      actor: 'isac322',
      actorTrusted: true,
      projectOwner: 'isac322',
    });
    const can = buildIssueContinueAsNewInput({
      input: {
        repo: 'isac322/homelab',
        issueNumber: 55,
        defaultBranch: 'master',
        title: 'Old',
        body: 'Old body',
        actor: 'isac322',
        actorTrusted: true,
        projectOwner: 'isac322',
      },
      state,
      currentTitle: 'Updated',
      currentBody: 'Updated body',
      implementationBrief: 'Brief',
      codexLastTurnAtMs: 123,
      codexLastInputTokens: 456,
      checksPending: true,
      prDirty: false,
      pendingComments: [],
      pendingEdits: [],
      pendingPrSignals: [],
      pendingManual: null,
      eventSeq: 7,
    });
    expect(can.isContinueAsNew).toBe(true);
    expect(can.title).toBe('Updated');
    expect(can.implementationBrief).toBe('Brief');
    expect(can.eventSeq).toBe(7);
  });
});
