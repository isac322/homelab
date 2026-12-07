import type { EvaluatedReviewVerdict } from '../context-pack/r2-policy.js';
import type { ReviewReasoningEffort, ReviewTier } from '../context-pack/review-tier.js';
import type { CodingRunResult, IssueTaskMode } from '../harness/codex-runner.js';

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

export interface PrReviewWorkflowInput {
  repo: string;
  prNumber: number;
  baseSha: string;
  headSha: string;
  isBotAuthor: boolean;
  isDependabot: boolean;
  round?: number;
  normalDebounceMs?: number;
  forcePushDebounceMs?: number;
  lastReviewedSha?: string;
  lastPatchIds?: string[];
  sandboxTaskQueue?: string;
  shadowMode?: boolean;
}

export interface PrReviewWorkflowState {
  repo: string;
  prNumber: number;
  currentHeadSha: string;
  lastReviewedSha?: string;
  round: number;
  status: 'debouncing' | 'preflight' | 'reviewing' | 'publishing' | 'idle' | 'closed' | 'escalated';
  publishedCount: number;
  carryoverSkippedCount: number;
  cancelledRunsCount: number;
  shadowMode: boolean;
  lastShadowReportUri?: string;
  lastVerdictEvent?: string;
}

export interface PreflightResult {
  shouldReview: boolean;
  skipReason?: 'closed' | 'draft' | 'clean_carryover';
  carryoverApproved?: boolean;
  projectOwner: string;
  baseRef: string;
  baseSha?: string;
  headSha?: string;
  changedFiles: string[];
  currentPatchIds: string[];
  reviewTier?: ReviewTier;
  reasoningEffort?: ReviewReasoningEffort;
  enableCodeGraph?: boolean;
  tierTriggers?: string[];
}

export interface CodexReviewActivityInput {
  repo: string;
  prNumber: number;
  baseRef: string;
  baseSha: string;
  headSha: string;
  round: number;
  isBotAuthor: boolean;
  projectOwner: string;
  reviewTier?: ReviewTier;
  reasoningEffort?: ReviewReasoningEffort;
  enableCodeGraph?: boolean;
  tierTriggers?: string[];
  lastReviewedSha?: string;
}

export interface CodexReviewActivityOutput {
  verdict: EvaluatedReviewVerdict;
  summary: string;
  reviewBody?: string;
  modelSummary: string;
}

export interface IssueCommentEvent {
  commentId: number;
  author: string;
  body: string;
  actionRequired?: boolean;
}

export interface CiResultEvent {
  headSha: string;
  prNumber: number;
  passed: boolean;
  summary: string;
}

export interface IssueLifecycleWorkflowInput {
  repo: string;
  issueNumber: number;
  title: string;
  body: string;
  author: string;
  projectOwner: string;
  authorizedToImplement: boolean;
  prNumber?: number;
  repairStreak?: number;
  securityAdvisoryLocked?: boolean;
}

export interface IssueLifecycleState {
  repo: string;
  issueNumber: number;
  phase:
    | 'triage'
    | 'implement'
    | 'monitoring'
    | 'pr_repair'
    | 'escalated'
    | 'security_hold'
    | 'closed';
  repairStreak: number;
  prNumber?: number;
  securityAdvisoryLocked: boolean;
  lastSummary?: string;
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

export type { CodingRunResult, IssueTaskMode };
