import type {
  CodexReviewActivityInput,
  CodexReviewActivityOutput,
  MentionEvent,
  PackagedWorkspaceArtifact,
  PrFindingsSnapshot,
  PreflightResult,
  PublishReviewInput,
  RunBulgasariCodingActivityInput,
  RunBulgasariCodingActivityOutput,
  SecurityAdvisoryPayload,
  StagingVisualArtifactRef,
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

export interface BulgasariBuilderActivities {
  runBulgasariCodingActivity(
    input: RunBulgasariCodingActivityInput,
  ): Promise<RunBulgasariCodingActivityOutput>;

  packageAndUploadWorkspaceActivity(input: {
    repo: string;
    issueNumber: number;
    branchName: string;
    defaultBranch: string;
    manifestPath: string | null;
    bundlePutUrl: string;
    bundleS3Key: string;
    visualPutTickets: Array<{ s3Key: string; putUrl: string }>;
  }): Promise<PackagedWorkspaceArtifact>;

  cleanupIssueWorkspaceActivity(input: {
    repo: string;
    issueNumber: number;
    branchName: string;
  }): Promise<{ removedWorktree: boolean; removedCodexHome: boolean }>;

  runBuilderMaintenanceActivity(): Promise<{
    prunedCaches: boolean;
    requestedDockerJanitor: boolean;
  }>;
}

export interface BulgasariControlActivities {
  postCommentReactionActivity(input: {
    repo: string;
    targetType: 'issue_comment' | 'pull_request_review_comment';
    commentId: number;
    content: 'eyes';
  }): Promise<void>;

  applyIssueLabelsActivity(input: {
    repo: string;
    issueNumber: number;
    add: string[];
    remove: string[];
    managed?: boolean;
  }): Promise<{ applied: string[]; removed: string[] }>;

  postIdempotentCommentActivity(input: {
    repo: string;
    issueNumber: number;
    markerKey: string;
    body: string;
  }): Promise<{ id: number; htmlUrl: string; created: boolean }>;

  createSecurityAdvisoryActivity(input: {
    repo: string;
    issueNumber: number;
    idempotencyKey: string;
    advisory: SecurityAdvisoryPayload;
  }): Promise<{ ghsaId: string; htmlUrl: string; created: boolean }>;

  mintStagingUploadTicketsActivity(input: {
    repo: string;
    issueNumber: number;
    runId: string;
    maxVisualCount: number;
  }): Promise<{
    bundleS3Key: string;
    bundlePutUrl: string;
    logS3Key: string;
    logPutUrl: string;
    visualPutTickets: Array<{ s3Key: string; putUrl: string }>;
  }>;

  publishBundleAndPrActivity(input: {
    repo: string;
    issueNumber: number;
    defaultBranch: string;
    branchName: string;
    baseSha: string;
    headSha: string;
    remoteHeadSha: string | null;
    bundleS3Key: string;
    bundleSha256: string;
    bundleBytes: number;
    title: string;
    body: string;
    existingPrNumber?: number;
  }): Promise<{ prNumber: number; url: string; headSha: string; created: boolean }>;

  publishVisualEvidenceActivity(input: {
    repo: string;
    issueNumber: number;
    prNumber: number;
    headSha: string;
    defaultBranch: string;
    bodyIntro: string;
    artifacts: StagingVisualArtifactRef[];
    reuseExisting: boolean;
  }): Promise<{ evidenceUrl: string; bodyUpdated: boolean }>;

  reconcilePrStateActivity(input: {
    repo: string;
    prNumber: number;
  }): Promise<{
    prNumber: number;
    state: 'OPEN' | 'CLOSED' | 'MERGED';
    draft: boolean;
    known: boolean;
    ready: boolean;
    checksPending: boolean;
    headSha: string;
    headBranch: string;
    defaultBranch: string;
    defaultSha: string;
    title: string;
    body: string;
    url: string;
    findings: PrFindingsSnapshot;
  }>;

  assignAndNotifyPrReadyActivity(input: {
    repo: string;
    prNumber: number;
    projectOwner: string;
    expectedHeadSha: string;
  }): Promise<{ notified: boolean; assigned: boolean }>;

  squashMergePrActivity(input: {
    repo: string;
    prNumber: number;
    expectedHeadSha: string;
  }): Promise<{ merged: boolean; error?: string }>;

  signalHaechiRereviewActivity(input: {
    repo: string;
    prNumber: number;
    headSha: string;
    reason: string;
  }): Promise<void>;

  sweepStaleStagingObjectsActivity(): Promise<{ deletedCount: number }>;
}
