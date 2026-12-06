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

const publishActivities = proxyActivities<Pick<HaechiActivities, 'publishReviewActivity'>>({
  startToCloseTimeout: '2 minutes',
  retry: {
    maximumAttempts: 20,
    initialInterval: '2s',
    maximumInterval: '60s',
    backoffCoefficient: 2,
  },
});

const retainActivities = proxyActivities<Pick<HaechiActivities, 'retainHindsightActivity'>>({
  startToCloseTimeout: '1 minute',
  retry: {
    maximumAttempts: 3,
    initialInterval: '2s',
    backoffCoefficient: 2,
  },
});

/**
 * Durable per-PR review entity workflow (`pr-review:<repo>#<num>`):
 * - Debounces push bursts before running work
 * - Immediately cancels active LLM lens runs when a newer `synchronize` arrives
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

  const shortActivities = proxyActivities<
    Pick<
      HaechiActivities,
      'preflightPrActivity' | 'buildContextPackActivity' | 'synthesizeAndChallengeActivity'
    >
  >({
    ...sandboxQueueOpt,
    startToCloseTimeout: '4 minutes',
    heartbeatTimeout: '90 seconds',
    retry: {
      maximumAttempts: 5,
      initialInterval: '1s',
      backoffCoefficient: 2,
    },
  });

  const lensActivities = proxyActivities<Pick<HaechiActivities, 'runReviewLensActivity'>>({
    ...sandboxQueueOpt,
    startToCloseTimeout: '8 minutes',
    heartbeatTimeout: '90 seconds',
    cancellationType: 'WAIT_CANCELLATION_COMPLETED',
    retry: {
      maximumAttempts: 3,
      initialInterval: '2s',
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

    // Debounce burst pushes; any arriving synchronize resets pendingSync & debounce window.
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
        // Debounce window expired cleanly for `target`.
        state.currentHeadSha = target.headSha;
        currentBaseSha = target.baseSha;

        state.status = 'preflight';
        const preflight = await shortActivities.preflightPrActivity({
          repo: state.repo,
          prNumber: state.prNumber,
          baseSha: currentBaseSha,
          headSha: state.currentHeadSha,
          isDependabot: input.isDependabot,
          previousPatchIds: target.previousPatchIds ?? lastPatchIds,
          currentPatchIds: target.currentPatchIds,
        });

        if (!preflight.shouldReview) {
          if (preflight.skipReason === 'clean_carryover') {
            state.carryoverSkippedCount += 1;
            state.lastReviewedSha = state.currentHeadSha;
          } else if (preflight.skipReason === 'dependabot_d0') {
            const pubRes = await publishActivities.publishReviewActivity({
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
              summary: 'Auto-approved Dependabot D0 lockfile-only patch update.',
              idempotencyKey: `${state.repo}#${state.prNumber}@${state.currentHeadSha}:d0`,
              shadowMode,
              modelSummary: 'D0 (0 LLM calls)',
            });
            state.publishedCount += 1;
            state.lastReviewedSha = state.currentHeadSha;
            state.lastShadowReportUri = pubRes.shadowReportUri;
            state.lastVerdictEvent = 'APPROVE';
          }
          break;
        }

        const contextPackHandle = await shortActivities.buildContextPackActivity({
          repo: state.repo,
          prNumber: state.prNumber,
          baseSha: currentBaseSha,
          headSha: state.currentHeadSha,
          repoRoot: '.',
          unifiedDiff: '',
        });

        state.status = 'reviewing';
        const scope = new CancellationScope();
        activeScope = scope;
        let lensOutputs;
        try {
          lensOutputs = await scope.run(() =>
            Promise.all(
              preflight.lenses.map((lens) =>
                lensActivities.runReviewLensActivity({
                  repo: state.repo,
                  prNumber: state.prNumber,
                  round: state.round,
                  lens,
                  scope: preflight.modelScope,
                  repoRoot: '.',
                  contextPackHandle,
                }),
              ),
            ),
          );
        } catch (err) {
          activeScope = null;
          if (pendingSync || isClosed) {
            // Cancelled because a newer SHA arrived; re-enter debounce loop cleanly.
            continue;
          }
          throw err;
        }
        activeScope = null;

        // Guard against race where synchronize arrived right as lenses resolved.
        if (pendingSync || isClosed) {
          continue;
        }

        const verdict = await shortActivities.synthesizeAndChallengeActivity({
          repo: state.repo,
          prNumber: state.prNumber,
          headSha: state.currentHeadSha,
          round: state.round,
          isBotAuthor: input.isBotAuthor,
          projectOwner: preflight.projectOwner,
          lensOutputs,
        });

        state.status = 'publishing';
        const publishResult = await publishActivities.publishReviewActivity({
          repo: state.repo,
          prNumber: state.prNumber,
          headSha: state.currentHeadSha,
          round: state.round,
          verdict,
          summary: verdict.escalateToOwner
            ? `Escalating unresolved blocking findings to ${verdict.escalationMention ?? '@' + preflight.projectOwner} after round ${state.round}.`
            : `Completed round ${state.round} review (${verdict.event}).`,
          idempotencyKey: `${state.repo}#${state.prNumber}@${state.currentHeadSha}:r${state.round}`,
          shadowMode,
          modelSummary: `${preflight.modelScope} (${preflight.lenses.join(', ')})`,
        });

        state.publishedCount += 1;
        state.lastReviewedSha = state.currentHeadSha;
        state.lastShadowReportUri = publishResult.shadowReportUri;
        state.lastVerdictEvent = verdict.event;
        lastPatchIds = preflight.currentPatchIds;
        state.status = verdict.escalateToOwner ? 'escalated' : 'idle';
        state.round += 1;

        // Best-effort async memory retention (does not fail the PR review on memory backend error).
        try {
          await retainActivities.retainHindsightActivity({
            repo: state.repo,
            botTag: 'bot:haechi',
            entityKey: `pr-${state.prNumber}`,
            summary: `PR #${state.prNumber} round ${state.round - 1}: ${verdict.event} (${verdict.blockingFindings.length} blocking).`,
            referencedPaths: preflight.changedFiles,
          });
        } catch {
          // Swallow non-critical retain error
        }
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
