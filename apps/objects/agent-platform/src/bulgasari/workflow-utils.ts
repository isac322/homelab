// Pure deterministic helpers shared with Temporal workflow bundles (zero Node/external imports).

export type RepairCause = 'base' | 'checks' | 'review';

export const MAX_PR_REPAIR_STREAK = 3;
export const PR_REPAIR_BACKOFF_SECONDS = [3600, 4 * 3600, 16 * 3600] as const;
export const MAX_PR_REPAIRS_PER_WINDOW = 10;
export const PR_REPAIR_WINDOW_SECONDS = 24 * 3600;

export const PR_REPAIR_CAUSES: Readonly<Record<RepairCause, string>> = {
  base: 'an outdated or conflicting base',
  checks: 'failing checks',
  review: 'requested changes',
};

export interface RepairStreaksState {
  base: number;
  checks: number;
  review: number;
  checkNames: string[];
  backoff: Partial<Record<RepairCause, number>>;
  coolUntilMs: number | null;
  attemptsMs: number[];
  /**
   * Latched circuit-breaker state (`'backoff'` or `'window'`).
   * `'window'` intentionally remains latched even after 24h elapses and clears only when
   * the PR becomes `merge_ready` or a maintainer triggers a trusted manual repair mention.
   */
  stopped: 'backoff' | 'window' | null;
  attemptedFingerprint?: string | null;
}

export function createEmptyRepairStreaks(): RepairStreaksState {
  return {
    base: 0,
    checks: 0,
    review: 0,
    checkNames: [],
    backoff: {},
    coolUntilMs: null,
    attemptsMs: [],
    stopped: null,
    attemptedFingerprint: null,
  };
}

export interface PrFailedCheck {
  name: string;
  conclusionOrState: string;
  detailsUrl?: string;
}

export interface PrChangeRequestSummary {
  author: string;
  reviewId: number;
  commitId: string;
  body: string;
}

export interface PrReviewThreadSummaryForRepair {
  id: string;
  path: string | null;
  line: number | null;
  comments: Array<{ author: string; body: string; databaseId?: number }>;
}

export interface PrFindingsSnapshot {
  behind: boolean;
  conflicts: boolean;
  failedChecks: PrFailedCheck[];
  changeRequests: PrChangeRequestSummary[];
  reviewThreads: PrReviewThreadSummaryForRepair[];
  triggeredByReviewerBot?: boolean;
}

export interface ManualPrSignal {
  id: number;
  author: string;
  actorTrusted: boolean;
  body: string;
  kind: 'issue_comment' | 'pull_request_review' | 'pull_request_review_comment';
  path: string | null;
  line: number | null;
  reviewState: string | null;
}

const MANAGED_BRANCH_RE = /^bulgasaribot\/issue-([0-9]+)$/;

export function parseIssueNumberFromManagedBranch(branch: string | null | undefined): number | null {
  if (!branch) return null;
  const match = MANAGED_BRANCH_RE.exec(branch.trim());
  if (!match?.[1]) return null;
  const n = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export function formatDefaultManagedBranch(issueNumber: number): string {
  return `bulgasaribot/issue-${issueNumber}`;
}

export function hasActionableFindings(findings: PrFindingsSnapshot): boolean {
  return (
    findings.behind ||
    findings.conflicts ||
    findings.failedChecks.length > 0 ||
    findings.changeRequests.length > 0 ||
    findings.reviewThreads.length > 0
  );
}

export function extractRepairCauses(findings: PrFindingsSnapshot): RepairCause[] {
  const causes: RepairCause[] = [];
  if (findings.behind || findings.conflicts) causes.push('base');
  if (findings.failedChecks.length > 0) causes.push('checks');
  if (findings.changeRequests.length > 0 || findings.reviewThreads.length > 0) {
    causes.push('review');
  }
  return causes;
}

export function extractFailedCheckNames(findings: PrFindingsSnapshot): string[] {
  return [...new Set(findings.failedChecks.map((c) => c.name))].sort();
}

export type AutoRepairPlanDecision =
  | { kind: 'unchanged' }
  | { kind: 'cooling' }
  | { kind: 'start_cooling'; streaks: RepairStreaksState }
  | { kind: 'stop'; reason: string | null; streaks: RepairStreaksState }
  | { kind: 'queue'; streaks: RepairStreaksState };

/**
 * Deterministic auto-repair planning state machine:
 * - Tracks per-cause streaks (`base`, `checks`, `review`) independently so passing CI
 *   does NOT clear an unresolved `review` streak.
 * - Resets `checks` streak when the sorted set of failing check names changes.
 * - Runs staged cooldowns (`1h`, `4h`, `16h`) after `MAX_PR_REPAIR_STREAK = 3`.
 * - Enforces a hard sliding cap of `10` automatic repairs per `24h`.
 */
export function planAutoRepair(
  streaks: RepairStreaksState,
  findings: PrFindingsSnapshot,
  unchanged: boolean,
  nowMs: number,
): AutoRepairPlanDecision {
  if (streaks.stopped) {
    return unchanged ? { kind: 'unchanged' } : { kind: 'stop', reason: null, streaks };
  }

  const causes = extractRepairCauses(findings);
  const names = extractFailedCheckNames(findings);
  const counts: Record<RepairCause, number> = {
    base: streaks.base,
    checks: streaks.checks,
    review: streaks.review,
  };
  const backoff: Partial<Record<RepairCause, number>> = { ...streaks.backoff };

  if (
    causes.includes('checks') &&
    streaks.checkNames.length > 0 &&
    JSON.stringify(names) !== JSON.stringify(streaks.checkNames)
  ) {
    counts.checks = 0;
    delete backoff.checks;
  }

  const worn = causes.filter((c) => counts[c] >= MAX_PR_REPAIR_STREAK);
  const windowCutoff = nowMs - PR_REPAIR_WINDOW_SECONDS * 1000;
  const attemptsMs = streaks.attemptsMs.filter((t) => t > windowCutoff);

  const nextStateBase: RepairStreaksState = {
    ...counts,
    checkNames: names,
    backoff,
    coolUntilMs: null,
    attemptsMs,
    stopped: null,
    attemptedFingerprint: streaks.attemptedFingerprint ?? null,
  };

  if (worn.length === 0) {
    if (unchanged) {
      return { kind: 'unchanged' };
    }
  } else {
    if (streaks.coolUntilMs === null) {
      const stage = Math.max(...worn.map((c) => backoff[c] ?? 0));
      if (stage >= PR_REPAIR_BACKOFF_SECONDS.length) {
        const waits = PR_REPAIR_BACKOFF_SECONDS.map((s) => `${s / 3600} h`).join(', ');
        const causeDesc = worn.map((c) => PR_REPAIR_CAUSES[c]).join(' and ');
        return {
          kind: 'stop',
          reason: `${causeDesc} survived ${MAX_PR_REPAIR_STREAK} consecutive automatic repairs and every backoff retry (after ${waits})`,
          streaks: { ...nextStateBase, backoff, stopped: 'backoff' },
        };
      }
      for (const c of worn) {
        backoff[c] = stage + 1;
      }
      return {
        kind: 'start_cooling',
        streaks: {
          ...nextStateBase,
          backoff,
          coolUntilMs: nowMs + PR_REPAIR_BACKOFF_SECONDS[stage]! * 1000,
        },
      };
    }
    if (nowMs < streaks.coolUntilMs) {
      return { kind: 'cooling' };
    }
  }

  if (attemptsMs.length >= MAX_PR_REPAIRS_PER_WINDOW) {
    return {
      kind: 'stop',
      reason: `it already started ${attemptsMs.length} automatic repairs in the last ${PR_REPAIR_WINDOW_SECONDS / 3600} hours (limit ${MAX_PR_REPAIRS_PER_WINDOW}) and GitHub still reports blockers`,
      streaks: { ...nextStateBase, backoff, stopped: 'window' },
    };
  }

  const incremented: RepairStreaksState = {
    ...nextStateBase,
    base: causes.includes('base') ? counts.base + 1 : 0,
    checks: causes.includes('checks') ? counts.checks + 1 : 0,
    review: causes.includes('review') ? counts.review + 1 : 0,
    backoff: worn.length > 0 ? backoff : {},
    coolUntilMs: null,
    attemptsMs: [...attemptsMs, nowMs],
  };

  return { kind: 'queue', streaks: incremented };
}
