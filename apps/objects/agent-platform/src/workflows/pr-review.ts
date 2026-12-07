import {
  CancellationScope,
  condition,
  continueAsNew,
  defineQuery,
  defineSignal,
  proxyActivities,
  setHandler,
  workflowInfo,
} from '@temporalio/workflow';
import type { HaechiActivities } from '../activities/index.js';
import {
  CONTINUE_AS_NEW_HISTORY_THRESHOLD,
  DEFAULT_FORCE_PUSH_DEBOUNCE_MS,
  DEFAULT_NORMAL_DEBOUNCE_MS,
  type MentionEvent,
  type PrReviewWorkflowInput,
  type PrReviewWorkflowState,
  type SynchronizeEvent,
} from './types.js';

export const synchronizeSignal = defineSignal<[SynchronizeEvent]>('synchronize');
export const mentionSignal = defineSignal<[MentionEvent]>('mention');
export const closedSignal = defineSignal('closed');
export const getReviewStateQuery = defineQuery<PrReviewWorkflowState>('getReviewState');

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

/**
 * Durable per-PR review entity workflow (`pr-review:<repo>#<num>`):
 * - Debounces push bursts before running work
 * - Immediately cancels active Codex runs when a newer `synchronize` arrives
 * - Preserves clean merge/rebase reviews via patch-id carryover
 * - Publishes idempotently with 20x exponential retry (GraphQL/REST 502 immunity)
 */
export async function prReviewWorkflow(
  input: PrReviewWorkflowInput,
): Promise<PrReviewWorkflowState> {
  const normalDebounceMs = input.normalDebounceMs ?? DEFAULT_NORMAL_DEBOUNCE_MS;
  const forcePushDebounceMs = input.forcePushDebounceMs ?? DEFAULT_FORCE_PUSH_DEBOUNCE_MS;
  const shadowMode = input.shadowMode ?? false;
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
    round: input.round ?? 1,
    status: 'debouncing',
    publishedCount: 0,
    carryoverSkippedCount: 0,
    cancelledRunsCount: 0,
    shadowMode,
  };

  let currentBaseSha = input.baseSha;
  let lastPatchIds = input.lastPatchIds ?? [];
  let pendingSync: SynchronizeEvent | null = {
    headSha: input.headSha,
    baseSha: input.baseSha,
  };
  let activeScope: CancellationScope | null = null;
  let isClosed = false;

  setHandler(getReviewStateQuery, () => state);

  setHandler(closedSignal, () => {
    isClosed = true;
    state.status = 'closed';
    if (activeScope) {
      activeScope.cancel();
    }
  });

  setHandler(synchronizeSignal, (event) => {
    currentBaseSha = event.baseSha;
    state.currentHeadSha = event.headSha;
    pendingSync = event;
    if (activeScope) {
      state.cancelledRunsCount += 1;
      activeScope.cancel();
    }
  });

  setHandler(mentionSignal, (event) => {
    pendingSync = {
      headSha: event.targetHeadSha ?? state.currentHeadSha,
      baseSha: currentBaseSha,
    };
  });

  while (!isClosed) {
    if (!pendingSync) {
      state.status = 'idle';
      await condition(() => pendingSync !== null || isClosed);
      if (isClosed) break;
    }

    state.status = 'debouncing';
    while (pendingSync && !isClosed) {
      const target = pendingSync;
      const delayMs = target.forced ? forcePushDebounceMs : normalDebounceMs;
      pendingSync = null;
      const interrupted = await condition(
        () => pendingSync !== null || isClosed,
        delayMs,
      );
      if (isClosed) break;
      if (!interrupted) {
        state.currentHeadSha = target.headSha;
        currentBaseSha = target.baseSha;

        state.status = 'preflight';
        const eligiblePreviousPatchIds =
          target.previousPatchIds ?? (state.lastVerdictEvent === 'APPROVE' ? lastPatchIds : []);
        const preflight = await preflightActivities.preflightPrActivity({
          repo: state.repo,
          prNumber: state.prNumber,
          baseSha: currentBaseSha,
          headSha: state.currentHeadSha,
          isDependabot: input.isDependabot,
          previousPatchIds: eligiblePreviousPatchIds,
          currentPatchIds: target.currentPatchIds,
        });

        if (preflight.baseSha) {
          currentBaseSha = preflight.baseSha;
        }
        if (preflight.headSha) {
          state.currentHeadSha = preflight.headSha;
        }

        if (!preflight.shouldReview) {
          if (preflight.skipReason === 'clean_carryover') {
            if (!shadowMode) {
              await publishActivities.publishReviewActivity({
                repo: state.repo,
                prNumber: state.prNumber,
                headSha: state.currentHeadSha,
                round: state.round,
                verdict: {
                  event: 'APPROVE',
                  blockingFindings: [],
                  nonBlockingFindings: [],
                  escalateToOwner: false,
                },
                summary: `Clean merge/rebase carryover from ${state.lastReviewedSha?.slice(0, 8) ?? 'previous approved head'} (identical patch-ids).`,
                reviewBody: `Clean merge/rebase carryover from previously approved commit \`${state.lastReviewedSha ?? ''}\` (verified identical \`git patch-id\`).`,
                carryover: true,
                idempotencyKey: `${state.repo}#${state.prNumber}@${state.currentHeadSha}:carryover-r${state.round}`,
                shadowMode,
              });
              state.publishedCount += 1;
              state.lastVerdictEvent = 'APPROVE';
            }
            state.carryoverSkippedCount += 1;
            state.lastReviewedSha = state.currentHeadSha;
          }
          break;
        }

        state.status = 'reviewing';
        await publishActivities
          .setReviewStatusActivity({
            repo: state.repo,
            headSha: state.currentHeadSha,
            state: 'pending',
            description: 'Review in progress',
            shadowMode,
          })
          .catch(() => undefined);
        const scope = new CancellationScope();
        activeScope = scope;
        let reviewOutput;
        try {
          reviewOutput = await scope.run(() =>
            reviewActivities.runCodexReviewActivity({
              repo: state.repo,
              prNumber: state.prNumber,
              baseRef: preflight.baseRef,
              baseSha: currentBaseSha,
              headSha: state.currentHeadSha,
              round: state.round,
              isBotAuthor: input.isBotAuthor,
              projectOwner: preflight.projectOwner,
              reviewTier: preflight.reviewTier,
              reasoningEffort: preflight.reasoningEffort,
              enableCodeGraph: preflight.enableCodeGraph,
              tierTriggers: preflight.tierTriggers,
              lastReviewedSha: state.lastReviewedSha,
            }),
          );
        } catch (err) {
          activeScope = null;
          if (pendingSync || isClosed) {
            continue;
          }
          throw err;
        }
        activeScope = null;

        if (pendingSync || isClosed) {
          continue;
        }

        const verdict = reviewOutput.verdict;
        state.status = 'publishing';
        const publishResult = await publishActivities.publishReviewActivity({
          repo: state.repo,
          prNumber: state.prNumber,
          headSha: state.currentHeadSha,
          round: state.round,
          verdict,
          summary: verdict.escalateToOwner
            ? `Escalating unresolved blocking findings to ${verdict.escalationMention ?? '@' + preflight.projectOwner} after round ${state.round}.`
            : reviewOutput.summary,
          reviewBody: reviewOutput.reviewBody,
          idempotencyKey: `${state.repo}#${state.prNumber}@${state.currentHeadSha}:r${state.round}`,
          shadowMode,
          modelSummary: reviewOutput.modelSummary,
        });

        state.publishedCount += 1;
        state.lastReviewedSha = state.currentHeadSha;
        state.lastShadowReportUri = publishResult.shadowReportUri;
        state.lastVerdictEvent = verdict.event;
        lastPatchIds = preflight.currentPatchIds;
        state.status = verdict.escalateToOwner ? 'escalated' : 'idle';
        state.round += 1;
        break;
      }
    }

    if (workflowInfo().historyLength >= CONTINUE_AS_NEW_HISTORY_THRESHOLD && !isClosed) {
      await continueAsNew<typeof prReviewWorkflow>({
        ...input,
        baseSha: currentBaseSha,
        headSha: state.currentHeadSha,
        round: state.round,
        lastReviewedSha: state.lastReviewedSha,
        lastPatchIds,
      });
    }
  }

  return state;
}
