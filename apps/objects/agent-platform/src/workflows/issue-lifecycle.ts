import {
  condition,
  continueAsNew,
  defineQuery,
  defineSignal,
  proxyActivities,
  setHandler,
  workflowInfo,
} from '@temporalio/workflow';
import type { BulgasariActivities, HaechiActivities } from '../activities/index.js';
import {
  CONTINUE_AS_NEW_HISTORY_THRESHOLD,
  MAX_PR_REPAIR_STREAK,
  type CiResultEvent,
  type IssueCommentEvent,
  type IssueLifecycleState,
  type IssueLifecycleWorkflowInput,
} from './types.js';

export const commentSignal = defineSignal<[IssueCommentEvent]>('comment');
export const ciResultSignal = defineSignal<[CiResultEvent]>('ciResult');
export const closedSignal = defineSignal('closed');
export const getIssueStateQuery = defineQuery<IssueLifecycleState>('getIssueState');

const codingActivities = proxyActivities<BulgasariActivities>({
  startToCloseTimeout: '25 minutes',
  heartbeatTimeout: '2 minutes',
  retry: {
    maximumAttempts: 3,
    initialInterval: '5s',
    backoffCoefficient: 2,
  },
});

const memoryActivities = proxyActivities<Pick<HaechiActivities, 'retainHindsightActivity'>>({
  startToCloseTimeout: '1 minute',
  retry: {
    maximumAttempts: 3,
    initialInterval: '2s',
    backoffCoefficient: 2,
  },
});

/**
 * Durable per-issue lifecycle workflow (`issue-lifecycle:<repo>#<num>`):
 * - Triage (with immediate private `security_advisory` circuit breaker)
 * - Implementation on PVC worktree + S3 git bundle handoff
 * - PR-repair monitoring loop guarded by `MAX_PR_REPAIR_STREAK = 3`
 */
export async function issueLifecycleWorkflow(
  input: IssueLifecycleWorkflowInput,
): Promise<IssueLifecycleState> {
  const state: IssueLifecycleState = {
    repo: input.repo,
    issueNumber: input.issueNumber,
    phase: input.prNumber ? 'monitoring' : 'triage',
    repairStreak: input.repairStreak ?? 0,
    prNumber: input.prNumber,
    securityAdvisoryLocked: input.securityAdvisoryLocked ?? false,
  };

  const signals: {
    closed: boolean;
    comment: IssueCommentEvent | null;
    ciFailure: CiResultEvent | null;
  } = {
    closed: false,
    comment: null,
    ciFailure: null,
  };

  setHandler(getIssueStateQuery, () => state);
  setHandler(closedSignal, () => {
    signals.closed = true;
    state.phase = 'closed';
  });
  setHandler(commentSignal, (event) => {
    signals.comment = event;
  });
  setHandler(ciResultSignal, (event) => {
    if (!event.passed) {
      signals.ciFailure = event;
    } else {
      state.repairStreak = 0;
    }
  });

  if (state.securityAdvisoryLocked) {
    state.phase = 'security_hold';
    return state;
  }

  if (state.phase === 'triage' && !signals.closed) {
    const triageResult = await codingActivities.runCodingTaskActivity({
      repo: input.repo,
      issueNumber: input.issueNumber,
      title: input.title,
      body: input.body,
      mode: 'triage',
      repoRoot: '.',
    });
    state.lastSummary = triageResult.summary;

    if (triageResult.securityAdvisory) {
      state.securityAdvisoryLocked = true;
      state.phase = 'security_hold';
      await codingActivities.notifyOwnerActivity({
        repo: input.repo,
        issueNumber: input.issueNumber,
        projectOwner: input.projectOwner,
        reason: 'Potential security advisory detected during triage; halting public actions.',
        privateSecurityHold: true,
      });
      return state;
    }

    if (input.authorizedToImplement && triageResult.triageOutcome === 'reproduced') {
      state.phase = 'implement';
      const implResult = await codingActivities.runCodingTaskActivity({
        repo: input.repo,
        issueNumber: input.issueNumber,
        title: input.title,
        body: input.body,
        mode: 'implement',
        repoRoot: '.',
      });
      state.lastSummary = implResult.summary;

      if (implResult.securityAdvisory) {
        state.securityAdvisoryLocked = true;
        state.phase = 'security_hold';
        await codingActivities.notifyOwnerActivity({
          repo: input.repo,
          issueNumber: input.issueNumber,
          projectOwner: input.projectOwner,
          reason: 'Security advisory discovered during implementation; locking public handoff.',
          privateSecurityHold: true,
        });
        return state;
      }

      if (implResult.passedAllChecks) {
        const bundle = await codingActivities.createBundleArtifactActivity({
          repo: input.repo,
          issueNumber: input.issueNumber,
          branchName: `bulgasaribot/issue-${input.issueNumber}`,
          headSha: `issue-${input.issueNumber}-head`,
        });
        const published = await codingActivities.publishPullRequestActivity({
          repo: input.repo,
          issueNumber: input.issueNumber,
          bundle,
          summary: implResult.summary,
        });
        state.prNumber = published.prNumber;
      }
    }

    state.phase = 'monitoring';
  }

  while (!signals.closed) {
    await condition(
      () => signals.comment !== null || signals.ciFailure !== null || signals.closed,
    );
    if (signals.closed) break;

    if (signals.ciFailure) {
      const failure = signals.ciFailure;
      signals.ciFailure = null;
      state.repairStreak += 1;

      if (state.repairStreak > MAX_PR_REPAIR_STREAK) {
        state.phase = 'escalated';
        await codingActivities.notifyOwnerActivity({
          repo: input.repo,
          issueNumber: input.issueNumber,
          projectOwner: input.projectOwner,
          reason: `Exceeded MAX_PR_REPAIR_STREAK (${MAX_PR_REPAIR_STREAK}) on PR #${failure.prNumber}: ${failure.summary}`,
        });
        break;
      }

      state.phase = 'pr_repair';
      const repair = await codingActivities.runCodingTaskActivity({
        repo: input.repo,
        issueNumber: input.issueNumber,
        title: input.title,
        body: `CI failure on PR #${failure.prNumber}: ${failure.summary}`,
        mode: 'pr_repair',
        repoRoot: '.',
      });
      state.lastSummary = repair.summary;

      if (repair.passedAllChecks) {
        const bundle = await codingActivities.createBundleArtifactActivity({
          repo: input.repo,
          issueNumber: input.issueNumber,
          branchName: `bulgasaribot/issue-${input.issueNumber}`,
          headSha: `repair-${state.repairStreak}`,
        });
        await codingActivities.publishPullRequestActivity({
          repo: input.repo,
          issueNumber: input.issueNumber,
          existingPrNumber: failure.prNumber,
          bundle,
          summary: repair.summary,
        });
      }
      state.phase = 'monitoring';
    } else if (signals.comment) {
      const comment = signals.comment;
      signals.comment = null;
      if (comment.actionRequired) {
        const followup = await codingActivities.runCodingTaskActivity({
          repo: input.repo,
          issueNumber: input.issueNumber,
          title: input.title,
          body: `Follow-up comment from ${comment.author}: ${comment.body}`,
          mode: 'pr_repair',
          repoRoot: '.',
        });
        state.lastSummary = followup.summary;
      }
    }

    try {
      await memoryActivities.retainHindsightActivity({
        repo: input.repo,
        botTag: 'bot:bulgasari',
        entityKey: `issue-${input.issueNumber}`,
        summary: state.lastSummary ?? `Issue #${input.issueNumber} phase=${state.phase}`,
        referencedPaths: [],
      });
    } catch {
      // Best-effort retain
    }

    if (workflowInfo().historyLength >= CONTINUE_AS_NEW_HISTORY_THRESHOLD && !signals.closed) {
      await continueAsNew<typeof issueLifecycleWorkflow>({
        ...input,
        prNumber: state.prNumber,
        repairStreak: state.repairStreak,
        securityAdvisoryLocked: state.securityAdvisoryLocked,
      });
    }
  }

  return state;
}
