import {
  type ManualPrSignal,
  type PrFindingsSnapshot,
  type RepairStreaksState,
  createEmptyRepairStreaks,
  formatDefaultManagedBranch,
  planAutoRepair,
} from '../bulgasari/workflow-utils.js';
import type {
  IssueCommentSignalEvent,
  IssueEditedSignalEvent,
  IssueLifecycleState,
  IssueLifecycleWorkflowInput,
  PrSignalEvent,
} from '../workflows/types.js';

export const MAX_QUEUED_SIGNALS = 50;
export const CHECKS_PENDING_POLL_MS = 5 * 60_000;
export const POST_PUSH_PENDING_POLL_MS = 30_000;
export const POST_PUSH_POLL_WINDOW_MS = 90_000;
export const OPEN_PR_IDLE_SWEEP_MS = 6 * 3600_000;

export interface AttentionActionPlan {
  nextPhase: 'monitoring' | 'triaged' | 'triage';
  clearPendingManual: boolean;
  resetRepairStreaks: boolean;
  setPrDirty: boolean;
  enqueueSyntheticRetryComment: boolean;
}

export type RepairExecutionDecision =
  | { kind: 'noop' }
  | { kind: 'repair'; streaks: RepairStreaksState }
  | { kind: 'stop'; streaks: RepairStreaksState; reason: string | null }
  | { kind: 'cooling'; streaks: RepairStreaksState };

/**
 * Creates the initial durable issue lifecycle state from workflow input, honoring Continue-As-New carryover.
 */
export function createInitialIssueState(input: IssueLifecycleWorkflowInput): IssueLifecycleState {
  return {
    repo: input.repo,
    issueNumber: input.issueNumber,
    phase: input.phase ?? (input.prNumber ? 'monitoring' : 'triage'),
    prNumber: input.prNumber,
    branchName: input.branchName ?? formatDefaultManagedBranch(input.issueNumber),
    headSha: input.headSha,
    notifiedHead: input.notifiedHead,
    repairStreaks: input.repairStreaks ?? createEmptyRepairStreaks(),
    securityAdvisoryLocked: input.securityAdvisoryLocked ?? false,
    codexThreadId: input.codexThreadId ?? null,
    codexTurnCount: input.codexTurnCount ?? 0,
    attentionState: input.attentionState ?? { active: false, reason: '', stage: '' },
    lastSummary: input.lastSummary,
  };
}

/**
 * Appends `item` to `queue` while keeping queue length bounded at `maxLen`.
 */
export function enqueueBounded<T>(
  queue: T[],
  item: T,
  maxLen = MAX_QUEUED_SIGNALS,
): boolean {
  if (queue.length >= maxLen) {
    return false;
  }
  queue.push(item);
  return true;
}

/**
 * Returns whether an issue has crossed into implementation/PR tracking phases.
 */
export function isInImplementationPhase(
  state: Pick<IssueLifecycleState, 'prNumber' | 'phase'>,
): boolean {
  return (
    Boolean(state.prNumber) ||
    state.phase === 'implementing' ||
    state.phase === 'monitoring' ||
    state.phase === 'pr_repair'
  );
}

export function shouldRunInitialTriage(params: {
  isContinueAsNew?: boolean;
  triggerKind?: IssueLifecycleWorkflowInput['triggerKind'];
  phase: IssueLifecycleState['phase'];
  isClosed: boolean;
}): boolean {
  return (
    !params.isContinueAsNew &&
    params.triggerKind !== 'pr_signal' &&
    params.triggerKind !== 'issue_comment' &&
    params.phase === 'triage' &&
    !params.isClosed
  );
}

/**
 * Computes state transitions for operator `dismiss` or `retry` actions while in or leaving `needs_attention`.
 */
export function planAttentionAction(params: {
  action: 'dismiss' | 'retry';
  hasPr: boolean;
  hasPendingComments: boolean;
}): AttentionActionPlan {
  if (params.action === 'dismiss') {
    return {
      nextPhase: params.hasPr ? 'monitoring' : 'triaged',
      clearPendingManual: true,
      resetRepairStreaks: false,
      setPrDirty: false,
      enqueueSyntheticRetryComment: false,
    };
  }
  if (params.hasPr) {
    return {
      nextPhase: 'monitoring',
      clearPendingManual: false,
      resetRepairStreaks: true,
      setPrDirty: true,
      enqueueSyntheticRetryComment: false,
    };
  }
  return {
    nextPhase: 'triage',
    clearPendingManual: false,
    resetRepairStreaks: false,
    setPrDirty: false,
    enqueueSyntheticRetryComment: !params.hasPendingComments,
  };
}

export function buildSyntheticRetryComment(params: {
  deliveryId: string;
  projectOwner: string;
  title: string;
}): IssueCommentSignalEvent {
  return {
    deliveryId: params.deliveryId,
    commentId: 0,
    author: params.projectOwner,
    actorTrusted: true,
    title: params.title,
    body: 'Operator requested retry.',
  };
}

export function computeRepairFingerprint(params: {
  headSha: string;
  defaultSha: string;
  cause: 'review' | 'checks' | 'conflict';
  findings: PrFindingsSnapshot;
  manualId: number | null;
}): string {
  return JSON.stringify({
    head: params.headSha,
    base: params.defaultSha,
    cause: params.cause,
    findings: params.findings,
    manualId: params.manualId,
  });
}

/**
 * Decides whether a reconciled PR in `needs_repair` disposition should trigger coding repair,
 * enter cooldown, latch a stop comment, or stay idle because the fingerprint is unchanged.
 */
export function decideRepairExecution(params: {
  activeManual: ManualPrSignal | null;
  repairStreaks: RepairStreaksState;
  findings: PrFindingsSnapshot;
  fingerprint: string;
  nowMs: number;
}): RepairExecutionDecision {
  const unchanged = params.repairStreaks.attemptedFingerprint === params.fingerprint;
  if (params.activeManual) {
    if (unchanged) {
      return { kind: 'noop' };
    }
    return {
      kind: 'repair',
      streaks: {
        ...createEmptyRepairStreaks(),
        attemptedFingerprint: params.fingerprint,
      },
    };
  }

  const plan = planAutoRepair(params.repairStreaks, params.findings, unchanged, params.nowMs);
  if (plan.kind === 'stop') {
    return {
      kind: 'stop',
      streaks: { ...plan.streaks, attemptedFingerprint: params.fingerprint },
      reason: plan.reason,
    };
  }
  if (plan.kind === 'start_cooling') {
    return {
      kind: 'cooling',
      streaks: plan.streaks,
    };
  }
  if (plan.kind === 'queue') {
    return {
      kind: 'repair',
      streaks: { ...plan.streaks, attemptedFingerprint: params.fingerprint },
    };
  }
  return { kind: 'noop' };
}

export function shouldWakeIssueWorkflow(params: {
  isClosed: boolean;
  attentionActionRequested: 'retry' | 'dismiss' | null;
  phase: IssueLifecycleState['phase'];
  pendingCommentsCount: number;
  pendingEditsCount: number;
  prNumber?: number;
  pendingPrSignalsCount: number;
  prDirty: boolean;
}): boolean {
  return (
    params.isClosed ||
    params.attentionActionRequested !== null ||
    (params.phase !== 'needs_attention' &&
      (params.pendingCommentsCount > 0 ||
        params.pendingEditsCount > 0 ||
        (Boolean(params.prNumber) && (params.pendingPrSignalsCount > 0 || params.prDirty))))
  );
}

/**
 * Computes the next PR monitoring reconciliation timeout (30s right after push, 5m while checks
 * are pending, remaining repair cooldown, or 6h idle safety sweep), floored at 1000ms.
 */
export function computeMonitoringPollTimeoutMs(params: {
  checksPending: boolean;
  lastPushAtMs: number;
  coolUntilMs?: number | null;
  nowMs: number;
}): number {
  let timeoutMs = OPEN_PR_IDLE_SWEEP_MS;
  if (params.checksPending) {
    timeoutMs =
      params.lastPushAtMs > 0 && params.nowMs - params.lastPushAtMs < POST_PUSH_POLL_WINDOW_MS
        ? POST_PUSH_PENDING_POLL_MS
        : CHECKS_PENDING_POLL_MS;
  } else if (params.coolUntilMs && params.coolUntilMs > params.nowMs) {
    timeoutMs = Math.min(OPEN_PR_IDLE_SWEEP_MS, params.coolUntilMs - params.nowMs);
  }
  return Math.max(1000, timeoutMs);
}

export function buildIssueContinueAsNewInput(params: {
  input: IssueLifecycleWorkflowInput;
  state: IssueLifecycleState;
  currentTitle: string;
  currentBody: string;
  implementationBrief: string | null;
  codexLastTurnAtMs: number | null;
  codexLastInputTokens: number | null;
  checksPending: boolean;
  prDirty: boolean;
  pendingComments: IssueCommentSignalEvent[];
  pendingEdits: IssueEditedSignalEvent[];
  pendingPrSignals: PrSignalEvent[];
  pendingManual: ManualPrSignal | null;
  eventSeq: number;
}): IssueLifecycleWorkflowInput {
  return {
    ...params.input,
    title: params.currentTitle,
    body: params.currentBody,
    isContinueAsNew: true,
    phase: params.state.phase,
    prNumber: params.state.prNumber,
    branchName: params.state.branchName,
    headSha: params.state.headSha,
    notifiedHead: params.state.notifiedHead,
    repairStreaks: params.state.repairStreaks,
    securityAdvisoryLocked: params.state.securityAdvisoryLocked,
    implementationBrief: params.implementationBrief,
    lastSummary: params.state.lastSummary,
    codexThreadId: params.state.codexThreadId,
    codexTurnCount: params.state.codexTurnCount,
    codexLastTurnAtMs: params.codexLastTurnAtMs,
    codexLastInputTokens: params.codexLastInputTokens,
    attentionState: params.state.attentionState,
    checksPending: params.checksPending,
    prDirty: params.prDirty,
    pendingComments: params.pendingComments,
    pendingEdits: params.pendingEdits,
    pendingPrSignals: params.pendingPrSignals,
    pendingManual: params.pendingManual,
    eventSeq: params.eventSeq,
  };
}
