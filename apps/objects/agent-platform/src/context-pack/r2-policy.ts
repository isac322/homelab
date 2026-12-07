import { z } from 'zod';

export const FindingSeveritySchema = z.enum(['P0', 'P1', 'P2', 'P3']);
export type FindingSeverity = z.infer<typeof FindingSeveritySchema>;

export const ReviewFindingSchema = z.object({
  id: z.string().min(1),
  lens: z.string().min(1),
  severity: FindingSeveritySchema,
  path: z.string().min(1),
  line: z.number().int().positive(),
  title: z.string().min(1),
  evidence: z.string().min(1),
  suggestion: z.string().min(1),
  touchedInCurrentRound: z.boolean(),
});

export type ReviewFinding = z.infer<typeof ReviewFindingSchema>;

export interface ClassifiedFinding {
  finding: ReviewFinding;
  blocking: boolean;
  displayTitle: string;
  policyNote: string;
}

export type ReviewEventDecision = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';

export interface EvaluateReviewVerdictInput {
  round: number;
  isBotAuthor: boolean;
  projectOwner: string;
  findings: ReviewFinding[];
  blockingThresholdForEscalation?: number;
}

export interface EvaluatedReviewVerdict {
  event: ReviewEventDecision;
  blockingFindings: ClassifiedFinding[];
  nonBlockingFindings: ClassifiedFinding[];
  escalateToOwner: boolean;
  escalationMention?: string;
}

/**
 * Evaluates synthesized findings under Decision D6 (Option A):
 * - Round 1: P0/P1/P2 block.
 * - Round 2+:
 *   - P0/P1 always block.
 *   - P2 on lines modified in current round always blocks.
 *   - P2 on untouched lines (late-spotted): blocks bot PRs; non-blocking `[Late-spotted R1 P2]` on human PRs.
 * - Round 3+ with remaining blockers triggers `@project_owner` ping-pong circuit breaker.
 */
export function evaluateReviewVerdict(input: EvaluateReviewVerdictInput): EvaluatedReviewVerdict {
  const escalateRoundThreshold = input.blockingThresholdForEscalation ?? 3;
  const blockingFindings: ClassifiedFinding[] = [];
  const nonBlockingFindings: ClassifiedFinding[] = [];

  for (const finding of input.findings) {
    if (finding.severity === 'P0' || finding.severity === 'P1') {
      blockingFindings.push({
        finding,
        blocking: true,
        displayTitle: finding.title,
        policyNote: `${finding.severity} always blocks`,
      });
      continue;
    }

    if (finding.severity === 'P3') {
      nonBlockingFindings.push({
        finding,
        blocking: false,
        displayTitle: finding.title,
        policyNote: 'P3 advisory only',
      });
      continue;
    }

    // P2 evaluation
    if (input.round <= 1) {
      blockingFindings.push({
        finding,
        blocking: true,
        displayTitle: finding.title,
        policyNote: 'Round 1 P2 blocks',
      });
    } else if (finding.touchedInCurrentRound) {
      blockingFindings.push({
        finding,
        blocking: true,
        displayTitle: finding.title,
        policyNote: 'Round 2+ P2 on newly touched line blocks',
      });
    } else if (input.isBotAuthor) {
      blockingFindings.push({
        finding,
        blocking: true,
        displayTitle: finding.title,
        policyNote: 'Round 2+ untouched P2 stays blocking for bot-authored PRs (D6)',
      });
    } else {
      const prefixed = finding.title.startsWith('[Late-spotted R1 P2]')
        ? finding.title
        : `[Late-spotted R1 P2] ${finding.title}`;
      nonBlockingFindings.push({
        finding,
        blocking: false,
        displayTitle: prefixed,
        policyNote: 'Round 2+ untouched P2 is non-blocking on human PRs (D6)',
      });
    }
  }

  const hasBlockers = blockingFindings.length > 0;
  const escalateToOwner = hasBlockers && input.round >= escalateRoundThreshold;

  return {
    event: hasBlockers ? 'REQUEST_CHANGES' : 'APPROVE',
    blockingFindings,
    nonBlockingFindings,
    escalateToOwner,
    escalationMention: escalateToOwner ? `@${input.projectOwner}` : undefined,
  };
}

/**
 * Checks whether two commits share the exact same set of patch-ids (clean merge/rebase carryover).
 */
export function isCleanMergeOrRebaseCarryover(
  previousPatchIds: string[],
  currentPatchIds: string[],
): boolean {
  if (previousPatchIds.length === 0 || previousPatchIds.length !== currentPatchIds.length) {
    return false;
  }
  const prevSorted = [...previousPatchIds].sort();
  const currSorted = [...currentPatchIds].sort();
  return prevSorted.every((id, idx) => id === currSorted[idx]);
}
