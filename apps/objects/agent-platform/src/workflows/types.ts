import type {
  EvaluatedReviewVerdict,
  FindingSeverity,
  IncrementalDiffScope,
  OpenBlockingThreadRef,
} from '../context-pack/r2-policy.js';
import type { ReviewReasoningEffort, ReviewTier } from '../context-pack/review-tier.js';
import type { CodingRunResult, IssueTaskMode } from '../harness/codex-runner.js';
import type {
  BulgasariRunMode,
  ImplementResultPayload,
  SecurityAdvisoryPayload,
  TriageResultPayload,
  VisualMediaType,
} from '../bulgasari/contracts.js';
import type {
  ManualPrSignal,
  PrFindingsSnapshot,
  RepairStreaksState,
} from '../bulgasari/workflow-utils.js';

export const CONTINUE_AS_NEW_HISTORY_THRESHOLD = 2500;
export const DEFAULT_NORMAL_DEBOUNCE_MS = 20_000;
export const DEFAULT_FORCE_PUSH_DEBOUNCE_MS = 60_000;
export const MAX_PR_REPAIR_STREAK = 3;

export interface SynchronizeEvent {
  headSha: string;
  baseSha: string;
  forced?: boolean;
  previousPatchIds?: string[];
  currentPatchIds?: string[];
}

export interface MentionEvent {
  commentId: number;
  author: string;
  body: string;
  targetHeadSha?: string;
}

export interface ReviewThreadCommentSummary {
  author: string;
  role: 'bot' | 'maintainer' | 'author:untrusted';
  body: string;
  createdAt: string;
}

export interface PrReviewThreadSummary {
  threadId: string;
  isResolved: boolean;
  resolvedBy?: string;
  resolvedByMaintainer: boolean;
  isOutdated: boolean;
  path: string | null;
  line: number | null;
  side: 'RIGHT' | 'LEFT';
  fingerprint: string;
  severity: FindingSeverity;
  isBlocking: boolean;
  maintainerParticipated: boolean;
  hasUnansweredHumanReply: boolean;
  comments: ReviewThreadCommentSummary[];
}

export interface ThreadlessFindingRef {
  id: string;
  fingerprint: string;
  severity: FindingSeverity;
  blocking: boolean;
  summaryLine: string;
}

export interface PrReviewWorkflowInput {
  repo: string;
  prNumber: number;
  baseSha: string;
  headSha: string;
  isDependabot: boolean;
  round?: number;
  normalDebounceMs?: number;
  forcePushDebounceMs?: number;
  lastReviewedSha?: string;
  lastReviewedAt?: string;
  lastPatchIds?: string[];
  lastVerdictEvent?: string;
  ownerNotified?: boolean;
  publishedCount?: number;
  carryoverSkippedCount?: number;
  cancelledRunsCount?: number;
  isContinueAsNew?: boolean;
  initialPendingSync?: SynchronizeEvent | null;
  initialPendingMentions?: MentionEvent[];
  sandboxTaskQueue?: string;
  shadowMode?: boolean;
}

export interface PrReviewWorkflowState {
  repo: string;
  prNumber: number;
  currentHeadSha: string;
  lastReviewedSha?: string;
  lastReviewedAt?: string;
  round: number;
  status: 'debouncing' | 'preflight' | 'reviewing' | 'publishing' | 'idle' | 'error' | 'closed';
  publishedCount: number;
  carryoverSkippedCount: number;
  cancelledRunsCount: number;
  shadowMode: boolean;
  lastShadowReportUri?: string;
  lastVerdictEvent?: string;
  ownerNotified?: boolean;
  lastError?: string;
}

export interface PreflightResult {
  shouldReview: boolean;
  skipReason?: 'closed' | 'draft' | 'clean_carryover';
  carryoverApproved?: boolean;
  projectOwner: string;
  baseRef: string;
  baseSha?: string;
  headSha?: string;
  currentPatchIds: string[];
  reviewTier?: ReviewTier;
  reasoningEffort?: ReviewReasoningEffort;
  enableCodeGraph?: boolean;
  tierTriggers?: string[];
  threads?: PrReviewThreadSummary[];
  openBlockingThreads?: OpenBlockingThreadRef[];
  waivedFingerprints?: string[];
  threadlessFindings?: ThreadlessFindingRef[];
  recentIssueComments?: ReviewThreadCommentSummary[];
  incrementalScope?: IncrementalDiffScope;
}

export interface CodexReviewActivityInput {
  repo: string;
  prNumber: number;
  baseRef: string;
  baseSha: string;
  headSha: string;
  round: number;
  projectOwner: string;
  reviewTier?: ReviewTier;
  reasoningEffort?: ReviewReasoningEffort;
  enableCodeGraph?: boolean;
  tierTriggers?: string[];
  lastReviewedSha?: string;
  ownerNotified?: boolean;
  mentions?: MentionEvent[];
  threads?: PrReviewThreadSummary[];
  openBlockingThreads?: OpenBlockingThreadRef[];
  waivedFingerprints?: string[];
  threadlessFindings?: ThreadlessFindingRef[];
  recentIssueComments?: ReviewThreadCommentSummary[];
  incrementalScope?: IncrementalDiffScope;
}

export interface CodexReviewActivityOutput {
  verdict: EvaluatedReviewVerdict;
  summary: string;
  reviewBody?: string;
  modelSummary: string;
}

export interface PublishReviewInput {
  repo: string;
  prNumber: number;
  headSha: string;
  round: number;
  verdict: EvaluatedReviewVerdict;
  summary: string;
  reviewBody?: string;
  carryover?: boolean;
  idempotencyKey: string;
  shadowMode?: boolean;
  modelSummary?: string;
}

// --- Bulgasaribot Issue Lifecycle Types ---

export interface IssueCommentSignalEvent {
  deliveryId: string;
  commentId: number;
  author: string;
  actorTrusted: boolean;
  title: string;
  body: string;
}

export interface IssueEditedSignalEvent {
  deliveryId: string;
  author: string;
  actorTrusted: boolean;
  title: string;
  body: string;
}

export interface PrSignalEvent {
  deliveryId: string;
  prNumber?: number;
  headSha?: string;
  branchName?: string;
  prClosed?: boolean;
  manual?: ManualPrSignal | null;
  reactionKind?: 'issue_comment' | 'pull_request_review_comment';
  reactionCommentId?: number;
}

export interface BulgasariAttentionState {
  active: boolean;
  reason: string;
  stage: string;
}

export interface IssueLifecycleWorkflowInput {
  repo: string;
  issueNumber: number;
  defaultBranch: string;
  title: string;
  body: string;
  actor: string;
  actorTrusted: boolean;
  projectOwner: string;
  visualPaths?: string[];
  deliveryId?: string;
  triggerKind?: 'issue_opened' | 'issue_comment' | 'pr_signal';
  triggerCommentId?: number;
  builderTaskQueue?: string;
  controlTaskQueue?: string;
  // Carryover state across Continue-As-New:
  isContinueAsNew?: boolean;
  phase?: IssueLifecycleState['phase'];
  prNumber?: number;
  branchName?: string;
  headSha?: string;
  autoMerge?: boolean;
  notifiedHead?: string;
  repairStreaks?: RepairStreaksState;
  securityAdvisoryLocked?: boolean;
  implementationBrief?: string | null;
  lastSummary?: string;
  codexThreadId?: string | null;
  codexTurnCount?: number;
  codexLastTurnAtMs?: number | null;
  codexLastInputTokens?: number | null;
  attentionState?: BulgasariAttentionState;
  pendingComments?: IssueCommentSignalEvent[];
  pendingEdits?: IssueEditedSignalEvent[];
  pendingPrSignals?: PrSignalEvent[];
  lastPrCheckWaitMs?: number;
}

export interface IssueLifecycleState {
  repo: string;
  issueNumber: number;
  phase:
    | 'triage'
    | 'triaged'
    | 'implement'
    | 'implementing'
    | 'monitoring'
    | 'pr_repair'
    | 'needs_attention'
    | 'security_hold'
    | 'closed';
  prNumber?: number;
  branchName: string;
  headSha?: string;
  autoMerge: boolean;
  notifiedHead?: string;
  repairStreaks: RepairStreaksState;
  securityAdvisoryLocked: boolean;
  codexThreadId?: string | null;
  codexTurnCount: number;
  attentionState: BulgasariAttentionState;
  lastSummary?: string;
}

export interface StagingVisualArtifactRef {
  id: string;
  role: 'before' | 'after' | 'control';
  relpath: string;
  sha256: string;
  bytes: number;
  media_type: VisualMediaType;
  source_sha: string;
  caption: string;
  s3Key: string;
}

export interface PackagedWorkspaceArtifact {
  hasChanges: boolean;
  branchName: string;
  baseSha: string;
  headSha: string;
  remoteHeadSha: string | null;
  bundleS3Key?: string;
  bundleSha256?: string;
  bundleBytes?: number;
  visualArtifacts: StagingVisualArtifactRef[];
}

export interface RunBulgasariCodingActivityInput {
  runId: string;
  repo: string;
  issueNumber: number;
  prNumber?: number | null;
  branchName?: string | null;
  defaultBranch: string;
  mode: BulgasariRunMode;
  title: string;
  body: string;
  actor: string;
  actorTrusted: boolean;
  implementationBrief?: string | null;
  prFindings?: PrFindingsSnapshot | null;
  manualSignal?: ManualPrSignal | null;
  deadlineUtcIso?: string;
  lostTurnRetry?: boolean;
  priorSummaryHandoff?: string | null;
  resumeThreadId?: string | null;
  priorTurnCount?: number;
  priorLastTurnAtMs?: number | null;
  priorLastInputTokens?: number | null;
  logPutUrl?: string;
  logS3Key?: string;
}

export interface RunBulgasariCodingActivityOutput {
  mode: BulgasariRunMode;
  triageResult?: TriageResultPayload;
  implementResult?: ImplementResultPayload;
  codexThreadId: string | null;
  turnCount: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  resumed: boolean;
  logS3Key?: string;
}

export interface BundleHandoffResult {
  bundleRef: {
    uri: string;
    sha256: string;
    bytes: number;
  };
  visualRefs: Array<{
    uri: string;
    sha256: string;
    bytes: number;
  }>;
  branchName: string;
  headSha: string;
}

export interface PublishPrInput {
  repo: string;
  issueNumber: number;
  existingPrNumber?: number;
  bundle: BundleHandoffResult;
  summary: string;
}

export type {
  BulgasariRunMode,
  CodingRunResult,
  ImplementResultPayload,
  IssueTaskMode,
  ManualPrSignal,
  PrFindingsSnapshot,
  RepairStreaksState,
  SecurityAdvisoryPayload,
  TriageResultPayload,
  VisualMediaType,
};
