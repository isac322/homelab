import type { ModelScope } from '../config/models.js';
import type { ArtifactRef, ContextPack } from '../context-pack/builder.js';
import type { DependabotClassification } from '../context-pack/classifier.js';
import type { EvaluatedReviewVerdict, ReviewFinding } from '../context-pack/r2-policy.js';
import type { CodingRunResult, IssueTaskMode } from '../harness/bulgasari-adapter.js';
import type { LensOutput, ReviewLensId } from '../harness/lens-runner.js';

export const CONTINUE_AS_NEW_HISTORY_THRESHOLD = 2500;
export const DEFAULT_NORMAL_DEBOUNCE_MS = 90_000;
export const DEFAULT_FORCE_PUSH_DEBOUNCE_MS = 300_000;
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
  round1Findings?: ReviewFinding[];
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
  skipReason?: 'closed' | 'draft' | 'clean_carryover' | 'dependabot_d0';
  carryoverApproved?: boolean;
  isDependabot: boolean;
  dependabotTier?: DependabotClassification['tier'];
  changeKind: 'docs_prose' | 'code' | 'mixed';
  lenses: ReviewLensId[];
  modelScope: ModelScope;
  projectOwner: string;
  changedFiles: string[];
  currentPatchIds: string[];
}

export interface ContextPackHandle {
  inlinePack?: ContextPack;
  spilloverRef?: ArtifactRef;
  sha256: string;
  bytes: number;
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

export interface BundleHandoffResult {
  bundleRef: ArtifactRef;
  visualRefs: ArtifactRef[];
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

export interface SynthesizeChallengeInput {
  repo: string;
  prNumber: number;
  headSha: string;
  round: number;
  isBotAuthor: boolean;
  projectOwner: string;
  lensOutputs: LensOutput[];
}

export interface PublishReviewInput {
  repo: string;
  prNumber: number;
  headSha: string;
  round: number;
  verdict: EvaluatedReviewVerdict;
  summary: string;
  idempotencyKey: string;
  shadowMode?: boolean;
  modelSummary?: string;
}

export interface HindsightRetainInput {
  repo: string;
  botTag: 'bot:haechi' | 'bot:bulgasari';
  entityKey: string;
  summary: string;
  referencedPaths: string[];
}
