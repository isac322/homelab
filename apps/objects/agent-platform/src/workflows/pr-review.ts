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
  selectEligiblePreviousPatchIds,
} from '../core/review-machine.js';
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

  const machine = createInitialReviewMachine(input);
  let activeScope: CancellationScope | null = null;

  const cancelScopeIfRequested = (shouldCancelScope: boolean) => {
    if (shouldCancelScope && activeScope) {
      activeScope.cancel();
    }
  };

  setHandler(getReviewStateQuery, () => machine.state);

  setHandler(closedSignal, () => {
    const { shouldCancelScope } = applyClosedSignal(machine);
    cancelScopeIfRequested(shouldCancelScope);
  });

  setHandler(draftSignal, () => {
    const { shouldCancelScope } = applyDraftSignal(machine, Boolean(activeScope));
    cancelScopeIfRequested(shouldCancelScope);
  });

  setHandler(synchronizeSignal, (event) => {
    const { shouldCancelScope } = applySynchronizeSignal(machine, event, Boolean(activeScope));
    cancelScopeIfRequested(shouldCancelScope);
  });

  setHandler(mentionSignal, (event) => {
    const { shouldCancelScope } = applyMentionSignal(machine, event, Boolean(activeScope));
    cancelScopeIfRequested(shouldCancelScope);
  });

  setHandler(internalRereviewSignal, (event) => {
    const { shouldCancelScope } = applyInternalRereviewSignal(machine, event, Boolean(activeScope));
    cancelScopeIfRequested(shouldCancelScope);
  });

  while (!machine.isClosed) {
    if (!machine.pendingSync && machine.pendingMentions.length === 0) {
      if (machine.state.status !== 'error') {
        machine.state.status = 'idle';
      }
      await condition(
        () => machine.pendingSync !== null || machine.pendingMentions.length > 0 || machine.isClosed,
      );
      if (machine.isClosed) break;
    }

    if (machine.isDraft && !machine.pendingSync && machine.pendingMentions.length === 0) {
      continue;
    }

    machine.state.status = 'debouncing';
    while ((machine.pendingSync || machine.pendingMentions.length > 0) && !machine.isClosed) {
      const useV2 = patched('pr-review-v2-clean-arch');
      const turn = planReviewTurn(machine, { useV2, normalDebounceMs });
      if (turn.kind === 'skip_duplicate') {
        break;
      }
      const { target, targetMentions, delayMs } = turn;

      const interrupted = await condition(
        () =>
          machine.pendingSync !== null ||
          machine.pendingMentions.length > 0 ||
          machine.isClosed ||
          machine.isDraft,
        delayMs,
      );
      const debounceOutcome = handleInterruptOrRequeue(machine, targetMentions, interrupted);
      if (debounceOutcome === 'closed' || debounceOutcome === 'draft') break;
      if (debounceOutcome === 'requeued') continue;

      let targetHeadSha = target.headSha;
      let targetBaseSha = target.baseSha;
      machine.state.currentHeadSha = targetHeadSha;
      machine.currentBaseSha = targetBaseSha;

      const requeueIfInterrupted = (): boolean =>
        handleInterruptOrRequeue(machine, targetMentions) !== 'none';

      try {
        machine.state.status = 'preflight';
        const eligiblePreviousPatchIds = selectEligiblePreviousPatchIds(
          targetMentions,
          machine.state.lastVerdictEvent,
          machine.lastPatchIds,
        );

        const preflight = await preflightActivities.preflightPrActivity({
          repo: machine.state.repo,
          prNumber: machine.state.prNumber,
          baseSha: targetBaseSha,
          headSha: targetHeadSha,
          previousPatchIds: eligiblePreviousPatchIds,
          lastReviewedSha: machine.state.lastReviewedSha,
          lastReviewedAt: machine.state.lastReviewedAt,
          mentions: targetMentions,
        });

        if (requeueIfInterrupted()) {
          continue;
        }

        if (preflight.baseSha) {
          targetBaseSha = preflight.baseSha;
          machine.currentBaseSha = targetBaseSha;
        }
        if (preflight.headSha) {
          targetHeadSha = preflight.headSha;
          machine.state.currentHeadSha = targetHeadSha;
        }

        if (!preflight.shouldReview) {
          if (useV2 && preflight.skipReason === 'closed') {
            applyClosedSignal(machine);
            break;
          }
          if (preflight.skipReason === 'clean_carryover') {
            if (requeueIfInterrupted()) {
              continue;
            }
            const carryPublish = await publishActivities.publishReviewActivity({
              repo: machine.state.repo,
              prNumber: machine.state.prNumber,
              headSha: targetHeadSha,
              round: machine.state.round,
              verdict: {
                event: 'APPROVE',
                blockingFindings: [],
                nonBlockingFindings: [],
                threadActions: [],
                remainingOpenThreadIds: [],
                suppressedWaivedFingerprints: [],
                escalateToOwner: false,
              },
              summary: `Clean merge/rebase carryover from ${machine.state.lastReviewedSha?.slice(0, 8) ?? 'previous approved head'} (identical patch-ids).`,
              reviewBody: `Clean merge/rebase carryover from previously approved commit \`${machine.state.lastReviewedSha ?? ''}\` (verified identical \`git patch-id\`).`,
              carryover: true,
              idempotencyKey: buildCarryoverIdempotencyKey(
                machine.state.repo,
                machine.state.prNumber,
                targetHeadSha,
                machine.state.round,
              ),
            });
            if (carryPublish.status === 'skipped:stale') {
              if (
                targetMentions.length > 0 &&
                !machine.isClosed &&
                !machine.isDraft &&
                handleInterruptOrRequeue(machine, targetMentions, true) === 'requeued'
              ) {
                continue;
              }
              if (requeueIfInterrupted()) {
                continue;
              }
            } else if (carryPublish.status === 'skipped:closed') {
              if (useV2) {
                applyClosedSignal(machine);
              }
            } else {
              applyCarryoverPublished(machine, {
                headSha: targetHeadSha,
                publishedAt: carryPublish.publishedAt,
              });
            }
          }
          break;
        }

        machine.state.status = 'reviewing';
        await publishActivities
          .setReviewStatusActivity({
            repo: machine.state.repo,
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
              repo: machine.state.repo,
              prNumber: machine.state.prNumber,
              baseRef: preflight.baseRef,
              baseSha: targetBaseSha,
              headSha: targetHeadSha,
              round: machine.state.round,
              projectOwner: preflight.projectOwner,
              reviewTier: preflight.reviewTier,
              reasoningEffort: preflight.reasoningEffort,
              enableCodeGraph: preflight.enableCodeGraph,
              tierTriggers: preflight.tierTriggers,
              lastReviewedSha: machine.state.lastReviewedSha,
              ownerNotified: machine.state.ownerNotified,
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
            if (!machine.isClosed && !machine.isDraft) {
              machine.pendingMentions = mergeMentions(targetMentions, machine.pendingMentions);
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
        machine.state.status = 'publishing';
        const publishResult = await publishActivities.publishReviewActivity({
          repo: machine.state.repo,
          prNumber: machine.state.prNumber,
          headSha: targetHeadSha,
          round: machine.state.round,
          verdict,
          summary: reviewOutput.summary,
          reviewBody: reviewOutput.reviewBody,
          idempotencyKey: buildReviewIdempotencyKey({
            repo: machine.state.repo,
            prNumber: machine.state.prNumber,
            headSha: targetHeadSha,
            round: machine.state.round,
            useV2,
            targetMentions,
          }),
          modelSummary: reviewOutput.modelSummary,
        });

        if (publishResult.status === 'skipped:stale' || publishResult.status === 'skipped:closed') {
          if (publishResult.status === 'skipped:closed' && useV2) {
            applyClosedSignal(machine);
            break;
          }
          if (
            publishResult.status === 'skipped:stale' &&
            targetMentions.length > 0 &&
            !machine.isClosed &&
            !machine.isDraft &&
            handleInterruptOrRequeue(machine, targetMentions, true) === 'requeued'
          ) {
            continue;
          }
          if (requeueIfInterrupted()) {
            continue;
          }
          break;
        }

        applyReviewPublished(machine, {
          headSha: targetHeadSha,
          publishedAt: publishResult.publishedAt,
          verdictEvent: verdict.event,
          escalateToOwner: verdict.escalateToOwner,
          currentPatchIds: preflight.currentPatchIds,
          targetMentions,
          useV2,
        });
        break;
      } catch (err) {
        activeScope = null;
        if (isCancellation(err)) {
          const outcome = handleInterruptOrRequeue(machine, targetMentions);
          if (outcome === 'requeued') {
            continue;
          }
          break;
        }
        // Keep the durable PR entity workflow alive across non-cancellation transient failures.
        applyReviewError(machine, err);
        await publishActivities
          .setReviewStatusActivity({
            repo: machine.state.repo,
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
      !machine.isClosed
    ) {
      await continueAsNew<typeof prReviewWorkflow>(buildReviewContinueAsNewInput(input, machine));
    }
  }

  return machine.state;
}
