import type { ManualPrSignal, PrFindingsSnapshot } from '../bulgasari/workflow-utils.js';

export interface PrReadinessSnapshot {
  prNumber: number;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  draft: boolean;
  known: boolean;
  ready: boolean;
  checksPending: boolean;
  mergeable: string;
  mergeState: string;
  reviewStatusState: 'SUCCESS' | 'PENDING' | 'FAILURE' | 'MISSING';
  reviewStatusFailed: boolean;
  expectsHaechiReview: boolean;
  headSha: string;
  findings: PrFindingsSnapshot;
}

export type PrDisposition =
  | { kind: 'closed_or_merged'; state: 'CLOSED' | 'MERGED' }
  | { kind: 'pending_setup'; reason: 'unknown' | 'draft' }
  | { kind: 'awaiting_checks' }
  | { kind: 'awaiting_haechi_review'; state: 'PENDING' | 'MISSING' }
  | { kind: 'needs_repair'; cause: 'review' | 'checks' | 'conflict'; findings: PrFindingsSnapshot }
  | { kind: 'merge_ready'; headSha: string };

/**
 * Pure declarative state-machine classifier for a reconciliation snapshot of an open
 * bulgasaribot pull request. Auto-merge is intentionally unsupported: once a PR passes
 * all checks, reviews, and conflict gates, it transitions to `merge_ready` and waits
 * for maintainer merge.
 */
export function classifyPrDisposition(
  recon: PrReadinessSnapshot,
  manual: ManualPrSignal | null,
): PrDisposition {
  if (recon.state !== 'OPEN') {
    return { kind: 'closed_or_merged', state: recon.state };
  }
  if (!recon.known) {
    return { kind: 'pending_setup', reason: 'unknown' };
  }
  if (recon.draft) {
    return { kind: 'pending_setup', reason: 'draft' };
  }
  if (recon.checksPending) {
    return { kind: 'awaiting_checks' };
  }
  if (
    !manual &&
    recon.expectsHaechiReview &&
    (recon.reviewStatusState === 'PENDING' || recon.reviewStatusState === 'MISSING')
  ) {
    return { kind: 'awaiting_haechi_review', state: recon.reviewStatusState };
  }
  if (recon.ready && !manual) {
    return { kind: 'merge_ready', headSha: recon.headSha };
  }

  let cause: 'review' | 'checks' | 'conflict' = 'review';
  if (
    recon.findings.changeRequests.length > 0 ||
    recon.findings.reviewThreads.length > 0 ||
    recon.reviewStatusFailed ||
    recon.findings.triggeredByReviewerBot ||
    manual !== null
  ) {
    cause = 'review';
  } else if (recon.findings.failedChecks.length > 0) {
    cause = 'checks';
  } else if (
    recon.findings.conflicts ||
    recon.findings.behind ||
    recon.mergeable === 'CONFLICTING' ||
    recon.mergeState === 'DIRTY'
  ) {
    cause = 'conflict';
  }

  return {
    kind: 'needs_repair',
    cause,
    findings: recon.findings,
  };
}
