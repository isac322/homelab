import type {
  MentionEvent,
  PrReviewWorkflowInput,
  PrReviewWorkflowState,
  SynchronizeEvent,
} from '../workflows/types.js';

export const MAX_TRACKED_MENTION_IDS = 200;
const BULGASARI_BOT_AUTHOR = 'bulgasaribot[bot]';

export interface ReviewMachineState {
  state: PrReviewWorkflowState;
  currentBaseSha: string;
  lastPatchIds: string[];
  pendingSync: SynchronizeEvent | null;
  pendingMentions: MentionEvent[];
  processedMentionIds: Set<number>;
  isClosed: boolean;
  isDraft: boolean;
}

export interface SignalTransitionEffect {
  shouldCancelScope: boolean;
}

export type PlannedReviewTurn =
  | { kind: 'skip_duplicate' }
  | {
      kind: 'run';
      target: SynchronizeEvent;
      targetMentions: MentionEvent[];
      mentionOnly: boolean;
      delayMs: number;
    };

export type InterruptOutcome = 'closed' | 'draft' | 'requeued' | 'none';

/**
 * Creates initial state for a PR review entity workflow, restoring fields across Continue-As-New.
 */
export function createInitialReviewMachine(input: PrReviewWorkflowInput): ReviewMachineState {
  return {
    state: {
      repo: input.repo,
      prNumber: input.prNumber,
      currentHeadSha: input.headSha,
      lastReviewedSha: input.lastReviewedSha,
      lastReviewedAt: input.lastReviewedAt,
      round: input.round ?? 1,
      status: input.isContinueAsNew ? 'idle' : 'debouncing',
      publishedCount: input.publishedCount ?? 0,
      carryoverSkippedCount: input.carryoverSkippedCount ?? 0,
      cancelledRunsCount: input.cancelledRunsCount ?? 0,
      lastVerdictEvent: input.lastVerdictEvent,
      ownerNotified: input.ownerNotified ?? false,
    },
    currentBaseSha: input.baseSha,
    lastPatchIds: [...(input.lastPatchIds ?? [])],
    pendingSync: input.isContinueAsNew
      ? (input.initialPendingSync ?? null)
      : {
          headSha: input.headSha,
          baseSha: input.baseSha,
        },
    pendingMentions: [...(input.initialPendingMentions ?? [])],
    processedMentionIds: new Set<number>(input.initialProcessedMentionIds ?? []),
    isClosed: false,
    isDraft: false,
  };
}

/**
 * Merges two mention queues, deduplicating GitHub comments by positive `commentId` and internal
 * rereview requests by exact `(author, body, targetHeadSha)` tuple.
 */
export function mergeMentions(
  existing: readonly MentionEvent[],
  incoming: readonly MentionEvent[],
): MentionEvent[] {
  if (existing.length === 0) return [...incoming];
  if (incoming.length === 0) return [...existing];
  const seenIds = new Set(existing.filter((m) => m.commentId > 0).map((m) => m.commentId));
  const merged = [...existing];
  for (const m of incoming) {
    if (m.commentId > 0) {
      if (!seenIds.has(m.commentId)) {
        seenIds.add(m.commentId);
        merged.push(m);
      }
    } else if (
      !merged.some(
        (e) =>
          e.commentId === 0 &&
          e.author === m.author &&
          e.body === m.body &&
          e.targetHeadSha === m.targetHeadSha,
      )
    ) {
      merged.push(m);
    }
  }
  return merged;
}

/**
 * Tracks a processed positive comment ID in a bounded insertion-ordered LRU set.
 */
export function recordMentionIdLru(cache: Set<number>, id: number): void {
  if (id <= 0) return;
  if (cache.has(id)) {
    cache.delete(id);
  }
  cache.add(id);
  if (cache.size > MAX_TRACKED_MENTION_IDS) {
    const oldest = cache.values().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

export function applyClosedSignal(machine: ReviewMachineState): SignalTransitionEffect {
  machine.isClosed = true;
  machine.state.status = 'closed';
  return { shouldCancelScope: true };
}

export function applyDraftSignal(
  machine: ReviewMachineState,
  hasActiveScope = false,
): SignalTransitionEffect {
  machine.isDraft = true;
  machine.pendingSync = null;
  machine.pendingMentions = [];
  if (hasActiveScope) {
    machine.state.cancelledRunsCount += 1;
  }
  return { shouldCancelScope: hasActiveScope };
}

export function applySynchronizeSignal(
  machine: ReviewMachineState,
  event: SynchronizeEvent,
  hasActiveScope = false,
): SignalTransitionEffect {
  machine.isDraft = false;
  machine.currentBaseSha = event.baseSha;
  machine.state.currentHeadSha = event.headSha;
  machine.pendingSync = event;
  if (hasActiveScope) {
    machine.state.cancelledRunsCount += 1;
  }
  return { shouldCancelScope: hasActiveScope };
}

export function applyMentionSignal(
  machine: ReviewMachineState,
  event: MentionEvent,
  hasActiveScope = false,
): SignalTransitionEffect {
  machine.isDraft = false;
  machine.pendingMentions = mergeMentions(machine.pendingMentions, [event]);
  if (!machine.pendingSync) {
    machine.pendingSync = {
      headSha: event.targetHeadSha ?? machine.state.currentHeadSha,
      baseSha: machine.currentBaseSha,
    };
  } else if (event.targetHeadSha) {
    machine.pendingSync = {
      ...machine.pendingSync,
      headSha: event.targetHeadSha,
    };
  }
  if (hasActiveScope) {
    machine.state.cancelledRunsCount += 1;
  }
  return { shouldCancelScope: hasActiveScope };
}

export function applyInternalRereviewSignal(
  machine: ReviewMachineState,
  event: { requestId?: string; headSha: string; reason: string },
  hasActiveScope = false,
): SignalTransitionEffect {
  return applyMentionSignal(
    machine,
    {
      commentId: 0,
      author: BULGASARI_BOT_AUTHOR,
      body: event.reason,
      targetHeadSha: event.headSha,
    },
    hasActiveScope,
  );
}

/**
 * Consumes queued sync/mention events to plan the next debounce window or skip an already-reviewed SHA.
 */
export function planReviewTurn(
  machine: ReviewMachineState,
  opts: { useV2: boolean; normalDebounceMs: number },
): PlannedReviewTurn {
  const target: SynchronizeEvent = machine.pendingSync ?? {
    headSha: machine.state.currentHeadSha,
    baseSha: machine.currentBaseSha,
  };
  const rawMentions = [...machine.pendingMentions];
  const targetMentions = opts.useV2
    ? rawMentions.filter((m) => m.commentId <= 0 || !machine.processedMentionIds.has(m.commentId))
    : rawMentions;

  machine.pendingSync = null;
  machine.pendingMentions = [];

  if (
    opts.useV2 &&
    targetMentions.length === 0 &&
    machine.state.lastReviewedSha &&
    target.headSha === machine.state.lastReviewedSha
  ) {
    return { kind: 'skip_duplicate' };
  }

  const mentionOnly =
    targetMentions.length > 0 &&
    Boolean(machine.state.lastReviewedSha) &&
    target.headSha === machine.state.lastReviewedSha;
  const delayMs = mentionOnly ? Math.min(opts.normalDebounceMs, 1000) : opts.normalDebounceMs;

  return {
    kind: 'run',
    target,
    targetMentions,
    mentionOnly,
    delayMs,
  };
}

/**
 * Reconciles pending signals or cancellations mid-turn, clearing state on draft or re-queuing
 * unconsumed mentions ahead of newly arrived syncs.
 */
export function handleInterruptOrRequeue(
  machine: ReviewMachineState,
  targetMentions: readonly MentionEvent[],
  forceRequeue = false,
): InterruptOutcome {
  if (machine.isClosed) {
    return 'closed';
  }
  if (machine.isDraft) {
    machine.pendingSync = null;
    machine.pendingMentions = [];
    return 'draft';
  }
  if (forceRequeue || machine.pendingSync !== null || machine.pendingMentions.length > 0) {
    machine.pendingMentions = mergeMentions(targetMentions, machine.pendingMentions);
    return 'requeued';
  }
  return 'none';
}

/**
 * Carryover patch-id checks only qualify when no mention explicitly requested a fresh review
 * and the previous published verdict was `APPROVE`.
 */
export function selectEligiblePreviousPatchIds(
  targetMentions: readonly MentionEvent[],
  lastVerdictEvent: string | undefined,
  lastPatchIds: readonly string[],
): string[] {
  return targetMentions.length > 0
    ? []
    : lastVerdictEvent === 'APPROVE'
      ? [...lastPatchIds]
      : [];
}

export function buildCarryoverIdempotencyKey(
  repo: string,
  prNumber: number,
  headSha: string,
  round: number,
): string {
  return `${repo}#${prNumber}@${headSha}:carryover-r${round}`;
}

export function buildReviewIdempotencyKey(params: {
  repo: string;
  prNumber: number;
  headSha: string;
  round: number;
  useV2: boolean;
  targetMentions: readonly MentionEvent[];
}): string {
  const mentionTag =
    params.useV2 && params.targetMentions.length > 0
      ? `:m${params.targetMentions
          .map((m) => m.commentId)
          .sort((a, b) => a - b)
          .join(',')}`
      : '';
  return `${params.repo}#${params.prNumber}@${params.headSha}:r${params.round}${mentionTag}`;
}

export function applyCarryoverPublished(
  machine: ReviewMachineState,
  params: { headSha: string; publishedAt?: string },
): void {
  machine.state.publishedCount += 1;
  machine.state.lastVerdictEvent = 'APPROVE';
  machine.state.lastReviewedSha = params.headSha;
  if (params.publishedAt) {
    machine.state.lastReviewedAt = params.publishedAt;
  }
  machine.state.carryoverSkippedCount += 1;
  machine.state.lastError = undefined;
}

export function applyReviewPublished(
  machine: ReviewMachineState,
  params: {
    headSha: string;
    publishedAt?: string;
    verdictEvent: string;
    escalateToOwner: boolean;
    currentPatchIds: readonly string[];
    targetMentions: readonly MentionEvent[];
    useV2: boolean;
  },
): void {
  if (params.useV2) {
    for (const m of params.targetMentions) {
      recordMentionIdLru(machine.processedMentionIds, m.commentId);
    }
  }
  machine.state.publishedCount += 1;
  machine.state.lastReviewedSha = params.headSha;
  if (params.publishedAt) {
    machine.state.lastReviewedAt = params.publishedAt;
  }
  machine.state.lastVerdictEvent = params.verdictEvent;
  if (params.escalateToOwner) {
    machine.state.ownerNotified = true;
  }
  machine.lastPatchIds = [...params.currentPatchIds];
  machine.state.lastError = undefined;
  machine.state.status = 'idle';
  machine.state.round += 1;
}

export function applyReviewError(machine: ReviewMachineState, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  machine.state.status = 'error';
  machine.state.lastError = message.slice(0, 300);
}

export function buildReviewContinueAsNewInput(
  input: PrReviewWorkflowInput,
  machine: ReviewMachineState,
): PrReviewWorkflowInput {
  return {
    ...input,
    baseSha: machine.currentBaseSha,
    headSha: machine.state.currentHeadSha,
    round: machine.state.round,
    lastReviewedSha: machine.state.lastReviewedSha,
    lastReviewedAt: machine.state.lastReviewedAt,
    lastPatchIds: machine.lastPatchIds,
    lastVerdictEvent: machine.state.lastVerdictEvent,
    ownerNotified: machine.state.ownerNotified,
    publishedCount: machine.state.publishedCount,
    carryoverSkippedCount: machine.state.carryoverSkippedCount,
    cancelledRunsCount: machine.state.cancelledRunsCount,
    isContinueAsNew: true,
    initialPendingSync: machine.pendingSync,
    initialPendingMentions: machine.pendingMentions,
    initialProcessedMentionIds: [...machine.processedMentionIds],
  };
}
