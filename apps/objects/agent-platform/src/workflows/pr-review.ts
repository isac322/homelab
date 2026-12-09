import {
  CancellationScope,
  condition,
  continueAsNew,
  defineQuery,
  defineSignal,
  isCancellation,
  patched,
  proxyActivities,
  setHandler,
  workflowInfo,
} from '@temporalio/workflow';
import type { HaechiActivities } from '../activities/index.js';
import {
  CONTINUE_AS_NEW_HISTORY_THRESHOLD,
  DEFAULT_NORMAL_DEBOUNCE_MS,
  type MentionEvent,
  type PrReviewWorkflowInput,
  type PrReviewWorkflowState,
  type SynchronizeEvent,
} from './types.js';

export const synchronizeSignal = defineSignal<[SynchronizeEvent]>('synchronize');
export const mentionSignal = defineSignal<[MentionEvent]>('mention');
export const internalRereviewSignal = defineSignal<
  [{ requestId?: string; headSha: string; reason: string }]
>('internalRereview');
export const draftSignal = defineSignal('draft');
export const closedSignal = defineSignal('closed');
export const getReviewStateQuery = defineQuery<PrReviewWorkflowState>('getReviewState');

const MAX_TRACKED_MENTION_IDS = 200;

const publishActivities = proxyActivities<
  Pick<HaechiActivities, 'publishReviewActivity' | 'setReviewStatusActivity'>
>({
  startToCloseTimeout: '2 minutes',
  retry: {
    maximumAttempts: 20,
    initialInterval: '2s',
    maximumInterval: '60s',
    backoffCoefficient: 2,
  },
});

function mergeMentions(existing: MentionEvent[], incoming: MentionEvent[]): MentionEvent[] {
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

function recordMentionIdLru(cache: Set<number>, id: number): void {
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

/**
 * Durable per-PR review entity workflow (`pr-review:<repo>#<num>`):
 * - Always auto-reviews pushes without any hold (cancels active Codex runs mid-turn)
 * - Debounces push bursts before running preflight/Codex
 * - Fences local target SHAs so mid-activity pushes never corrupt lastReviewedSha
 * - Preserves `@haechibot` mention context & survives non-cancellation transient errors
 */
export async function prReviewWorkflow(
  input: PrReviewWorkflowInput,
): Promise<PrReviewWorkflowState> {
  const normalDebounceMs = input.normalDebounceMs ?? DEFAULT_NORMAL_DEBOUNCE_MS;
  const sandboxQueueOpt = input.sandboxTaskQueue ? { taskQueue: input.sandboxTaskQueue } : {};

  const preflightActivities = proxyActivities<Pick<HaechiActivities, 'preflightPrActivity'>>({
    ...sandboxQueueOpt,
    startToCloseTimeout: '4 minutes',
    heartbeatTimeout: '90 seconds',
    retry: {
      maximumAttempts: 5,
      initialInterval: '1s',
      backoffCoefficient: 2,
    },
  });

  const reviewActivities = proxyActivities<Pick<HaechiActivities, 'runCodexReviewActivity'>>({
    ...sandboxQueueOpt,
    startToCloseTimeout: '15 minutes',
    heartbeatTimeout: '2 minutes',
    cancellationType: 'WAIT_CANCELLATION_COMPLETED',
    retry: {
      maximumAttempts: 2,
      initialInterval: '5s',
      backoffCoefficient: 2,
    },
  });

  const state: PrReviewWorkflowState = {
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
  };

  let currentBaseSha = input.baseSha;
  let lastPatchIds = input.lastPatchIds ?? [];
  let pendingSync: SynchronizeEvent | null = input.isContinueAsNew
    ? (input.initialPendingSync ?? null)
    : {
        headSha: input.headSha,
        baseSha: input.baseSha,
      };
  let pendingMentions: MentionEvent[] = [...(input.initialPendingMentions ?? [])];
  const processedMentionIds = new Set<number>(input.initialProcessedMentionIds ?? []);
  let activeScope: CancellationScope | null = null;
  let isClosed = false;
  let isDraft = false;

  const enqueueMention = (event: MentionEvent) => {
    isDraft = false;
    pendingMentions = mergeMentions(pendingMentions, [event]);
    if (!pendingSync) {
      pendingSync = {
        headSha: event.targetHeadSha ?? state.currentHeadSha,
        baseSha: currentBaseSha,
      };
    } else if (event.targetHeadSha) {
      pendingSync = {
        ...pendingSync,
        headSha: event.targetHeadSha,
      };
    }
    if (activeScope) {
      state.cancelledRunsCount += 1;
      activeScope.cancel();
    }
  };

  setHandler(getReviewStateQuery, () => state);

  setHandler(closedSignal, () => {
    isClosed = true;
    state.status = 'closed';
    if (activeScope) {
      activeScope.cancel();
    }
  });

  setHandler(draftSignal, () => {
    isDraft = true;
    pendingSync = null;
    pendingMentions = [];
    if (activeScope) {
      state.cancelledRunsCount += 1;
      activeScope.cancel();
    }
  });

  setHandler(synchronizeSignal, (event) => {
    isDraft = false;
    currentBaseSha = event.baseSha;
    state.currentHeadSha = event.headSha;
    pendingSync = event;
    if (activeScope) {
      state.cancelledRunsCount += 1;
      activeScope.cancel();
    }
  });

  setHandler(mentionSignal, enqueueMention);

  setHandler(internalRereviewSignal, (event) => {
    enqueueMention({
      commentId: 0,
      author: 'bulgasaribot[bot]',
      body: event.reason,
      targetHeadSha: event.headSha,
    });
  });

  while (!isClosed) {
    if (!pendingSync && pendingMentions.length === 0) {
      if (state.status !== 'error') {
        state.status = 'idle';
      }
      await condition(() => pendingSync !== null || pendingMentions.length > 0 || isClosed);
      if (isClosed) break;
    }

    if (isDraft && !pendingSync && pendingMentions.length === 0) {
      continue;
    }

    state.status = 'debouncing';
    while ((pendingSync || pendingMentions.length > 0) && !isClosed) {
      const useV2 = patched('pr-review-v2-clean-arch');
      const target = pendingSync ?? {
        headSha: state.currentHeadSha,
        baseSha: currentBaseSha,
      };
      const rawMentions = [...pendingMentions];
      const targetMentions = useV2
        ? rawMentions.filter((m) => m.commentId <= 0 || !processedMentionIds.has(m.commentId))
        : rawMentions;
      if (
        useV2 &&
        targetMentions.length === 0 &&
        state.lastReviewedSha &&
        target.headSha === state.lastReviewedSha
      ) {
        pendingSync = null;
        pendingMentions = [];
        break;
      }

      const mentionOnly =
        targetMentions.length > 0 &&
        Boolean(state.lastReviewedSha) &&
        target.headSha === state.lastReviewedSha;
      const delayMs = mentionOnly ? Math.min(normalDebounceMs, 1000) : normalDebounceMs;

      pendingSync = null;
      pendingMentions = [];

      const interrupted = await condition(
        () => pendingSync !== null || pendingMentions.length > 0 || isClosed || isDraft,
        delayMs,
      );
      if (isClosed) break;
      if (isDraft) {
        pendingSync = null;
        pendingMentions = [];
        break;
      }
      if (interrupted) {
        pendingMentions = mergeMentions(targetMentions, pendingMentions);
        continue;
      }

      let targetHeadSha = target.headSha;
      let targetBaseSha = target.baseSha;
      state.currentHeadSha = targetHeadSha;
      currentBaseSha = targetBaseSha;

      const requeueIfInterrupted = (): boolean => {
        if (isClosed) return true;
        if (isDraft) {
          pendingSync = null;
          pendingMentions = [];
          return true;
        }
        if (pendingSync !== null || pendingMentions.length > 0) {
          pendingMentions = mergeMentions(targetMentions, pendingMentions);
          return true;
        }
        return false;
      };

      try {
        state.status = 'preflight';
        const eligiblePreviousPatchIds =
          targetMentions.length > 0
            ? []
            : state.lastVerdictEvent === 'APPROVE'
              ? lastPatchIds
              : [];

        const preflight = await preflightActivities.preflightPrActivity({
          repo: state.repo,
          prNumber: state.prNumber,
          baseSha: targetBaseSha,
          headSha: targetHeadSha,
          previousPatchIds: eligiblePreviousPatchIds,
          lastReviewedSha: state.lastReviewedSha,
          lastReviewedAt: state.lastReviewedAt,
          mentions: targetMentions,
        });

        if (requeueIfInterrupted()) {
          continue;
        }

        if (preflight.baseSha) {
          targetBaseSha = preflight.baseSha;
          currentBaseSha = targetBaseSha;
        }
        if (preflight.headSha) {
          targetHeadSha = preflight.headSha;
          state.currentHeadSha = targetHeadSha;
        }

        if (!preflight.shouldReview) {
          if (useV2 && preflight.skipReason === 'closed') {
            isClosed = true;
            state.status = 'closed';
            break;
          }
          if (preflight.skipReason === 'clean_carryover') {
            if (requeueIfInterrupted()) {
              continue;
            }
            const carryPublish = await publishActivities.publishReviewActivity({
              repo: state.repo,
              prNumber: state.prNumber,
              headSha: targetHeadSha,
              round: state.round,
              verdict: {
                event: 'APPROVE',
                blockingFindings: [],
                nonBlockingFindings: [],
                threadActions: [],
                remainingOpenThreadIds: [],
                suppressedWaivedFingerprints: [],
                escalateToOwner: false,
              },
              summary: `Clean merge/rebase carryover from ${state.lastReviewedSha?.slice(0, 8) ?? 'previous approved head'} (identical patch-ids).`,
              reviewBody: `Clean merge/rebase carryover from previously approved commit \`${state.lastReviewedSha ?? ''}\` (verified identical \`git patch-id\`).`,
              carryover: true,
              idempotencyKey: `${state.repo}#${state.prNumber}@${targetHeadSha}:carryover-r${state.round}`,
            });
            if (carryPublish.status === 'skipped:stale') {
              if (targetMentions.length > 0 && !isClosed && !isDraft) {
                pendingMentions = mergeMentions(targetMentions, pendingMentions);
                continue;
              }
              if (requeueIfInterrupted()) {
                continue;
              }
            } else if (carryPublish.status === 'skipped:closed') {
              if (useV2) {
                isClosed = true;
                state.status = 'closed';
              }
            } else {
              state.publishedCount += 1;
              state.lastVerdictEvent = 'APPROVE';
              state.lastReviewedSha = targetHeadSha;
              if (carryPublish.publishedAt) {
                state.lastReviewedAt = carryPublish.publishedAt;
              }
              state.carryoverSkippedCount += 1;
              state.lastError = undefined;
            }
          }
          break;
        }

        state.status = 'reviewing';
        await publishActivities
          .setReviewStatusActivity({
            repo: state.repo,
            headSha: targetHeadSha,
            state: 'pending',
            description: 'Review in progress',
          })
          .catch(() => undefined);

        if (requeueIfInterrupted()) {
          continue;
        }

        const scope = new CancellationScope();
        activeScope = scope;
        let reviewOutput;
        try {
          reviewOutput = await scope.run(() =>
            reviewActivities.runCodexReviewActivity({
              repo: state.repo,
              prNumber: state.prNumber,
              baseRef: preflight.baseRef,
              baseSha: targetBaseSha,
              headSha: targetHeadSha,
              round: state.round,
              projectOwner: preflight.projectOwner,
              reviewTier: preflight.reviewTier,
              reasoningEffort: preflight.reasoningEffort,
              enableCodeGraph: preflight.enableCodeGraph,
              tierTriggers: preflight.tierTriggers,
              lastReviewedSha: state.lastReviewedSha,
              ownerNotified: state.ownerNotified,
              mentions: targetMentions,
              threads: preflight.threads,
              openBlockingThreads: preflight.openBlockingThreads,
              waivedFingerprints: preflight.waivedFingerprints,
              threadlessFindings: preflight.threadlessFindings,
              recentIssueComments: preflight.recentIssueComments,
              incrementalScope: preflight.incrementalScope,
            }),
          );
        } catch (err) {
          activeScope = null;
          if (isCancellation(err) || requeueIfInterrupted()) {
            if (!isClosed && !isDraft) {
              pendingMentions = mergeMentions(targetMentions, pendingMentions);
              continue;
            }
            break;
          }
          throw err;
        }
        activeScope = null;

        if (requeueIfInterrupted()) {
          continue;
        }

        const verdict = reviewOutput.verdict;
        state.status = 'publishing';
        const mentionTag =
          useV2 && targetMentions.length > 0
            ? `:m${targetMentions.map((m) => m.commentId).sort((a, b) => a - b).join(',')}`
            : '';
        const publishResult = await publishActivities.publishReviewActivity({
          repo: state.repo,
          prNumber: state.prNumber,
          headSha: targetHeadSha,
          round: state.round,
          verdict,
          summary: reviewOutput.summary,
          reviewBody: reviewOutput.reviewBody,
          idempotencyKey: `${state.repo}#${state.prNumber}@${targetHeadSha}:r${state.round}${mentionTag}`,
          modelSummary: reviewOutput.modelSummary,
        });

        if (publishResult.status === 'skipped:stale' || publishResult.status === 'skipped:closed') {
          if (publishResult.status === 'skipped:closed' && useV2) {
            isClosed = true;
            state.status = 'closed';
            break;
          }
          if (publishResult.status === 'skipped:stale' && targetMentions.length > 0 && !isClosed && !isDraft) {
            pendingMentions = mergeMentions(targetMentions, pendingMentions);
            continue;
          }
          if (requeueIfInterrupted()) {
            continue;
          }
          break;
        }

        if (useV2) {
          for (const m of targetMentions) {
            recordMentionIdLru(processedMentionIds, m.commentId);
          }
        }
        state.publishedCount += 1;
        state.lastReviewedSha = targetHeadSha;
        if (publishResult.publishedAt) {
          state.lastReviewedAt = publishResult.publishedAt;
        }
        state.lastVerdictEvent = verdict.event;
        if (verdict.escalateToOwner) {
          state.ownerNotified = true;
        }
        lastPatchIds = preflight.currentPatchIds;
        state.lastError = undefined;
        state.status = 'idle';
        state.round += 1;
        break;
      } catch (err) {
        activeScope = null;
        if (isCancellation(err)) {
          if (isClosed) break;
          if (isDraft) {
            pendingSync = null;
            pendingMentions = [];
            break;
          }
          if (pendingSync !== null || pendingMentions.length > 0) {
            pendingMentions = mergeMentions(targetMentions, pendingMentions);
            continue;
          }
          break;
        }
        // Keep the durable PR entity workflow alive across non-cancellation transient failures.
        const message = err instanceof Error ? err.message : String(err);
        state.status = 'error';
        state.lastError = message.slice(0, 300);
        await publishActivities
          .setReviewStatusActivity({
            repo: state.repo,
            headSha: targetHeadSha,
            state: 'error',
            description: 'Review errored; push or mention to retry',
          })
          .catch(() => undefined);
        break;
      }
    }

    if (
      (workflowInfo().continueAsNewSuggested ||
        workflowInfo().historyLength >= CONTINUE_AS_NEW_HISTORY_THRESHOLD) &&
      !isClosed
    ) {
      await continueAsNew<typeof prReviewWorkflow>({
        ...input,
        baseSha: currentBaseSha,
        headSha: state.currentHeadSha,
        round: state.round,
        lastReviewedSha: state.lastReviewedSha,
        lastReviewedAt: state.lastReviewedAt,
        lastPatchIds,
        lastVerdictEvent: state.lastVerdictEvent,
        ownerNotified: state.ownerNotified,
        publishedCount: state.publishedCount,
        carryoverSkippedCount: state.carryoverSkippedCount,
        cancelledRunsCount: state.cancelledRunsCount,
        isContinueAsNew: true,
        initialPendingSync: pendingSync,
        initialPendingMentions: pendingMentions,
        initialProcessedMentionIds: [...processedMentionIds],
      });
    }
  }

  return state;
}
