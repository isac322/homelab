import type { CodingRunResult, IssueTaskMode } from '../harness/codex-runner.js';
import type {
  BundleHandoffResult,
  CodexReviewActivityInput,
  CodexReviewActivityOutput,
  MentionEvent,
  PreflightResult,
  PublishPrInput,
  PublishReviewInput,
} from '../workflows/types.js';

export interface HaechiActivities {
  preflightPrActivity(input: {
    repo: string;
    prNumber: number;
    baseSha: string;
    headSha: string;
    isDependabot: boolean;
    previousPatchIds?: string[];
    currentPatchIds?: string[];
    lastReviewedSha?: string;
    lastReviewedAt?: string;
    mentions?: MentionEvent[];
  }): Promise<PreflightResult>;

  runCodexReviewActivity(input: CodexReviewActivityInput): Promise<CodexReviewActivityOutput>;

  publishReviewActivity(
    input: PublishReviewInput,
  ): Promise<{ reviewId: string; status: string; publishedAt?: string; shadowReportUri?: string }>;

  setReviewStatusActivity(input: {
    repo: string;
    headSha: string;
    state: 'pending' | 'success' | 'failure' | 'error';
    description: string;
    targetUrl?: string;
    shadowMode?: boolean;
  }): Promise<void>;
}

export interface BulgasariActivities {
  runCodingTaskActivity(input: {
    repo: string;
    issueNumber: number;
    title: string;
    body: string;
    mode: IssueTaskMode;
    repoRoot: string;
  }): Promise<CodingRunResult>;

  createBundleArtifactActivity(input: {
    repo: string;
    issueNumber: number;
    branchName: string;
    headSha: string;
  }): Promise<BundleHandoffResult>;

  publishPullRequestActivity(input: PublishPrInput): Promise<{ prNumber: number; url: string }>;

  notifyOwnerActivity(input: {
    repo: string;
    issueNumber: number;
    projectOwner: string;
    reason: string;
    privateSecurityHold?: boolean;
  }): Promise<void>;
}
