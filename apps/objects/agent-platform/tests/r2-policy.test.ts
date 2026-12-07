import { describe, expect, it } from 'vitest';
import {
  evaluateReviewVerdict,
  isCleanMergeOrRebaseCarryover,
  type ReviewFinding,
} from '../src/context-pack/r2-policy.js';

function makeFinding(overrides: Partial<ReviewFinding> = {}): ReviewFinding {
  return {
    id: 'f-1',
    lens: 'correctness',
    severity: 'P2',
    path: 'src/lib.rs',
    line: 42,
    title: 'Missing edge guard',
    evidence: 'Null or empty value reaches parser',
    suggestion: 'Validate before parse',
    touchedInCurrentRound: false,
    ...overrides,
  };
}

describe('D6 Option A R2+ Policy', () => {
  it('makes untouched R2 P2 non-blocking with [Late-spotted R1 P2] prefix on human PRs', () => {
    const verdict = evaluateReviewVerdict({
      round: 2,
      isBotAuthor: false,
      projectOwner: 'isac322',
      findings: [makeFinding({ severity: 'P2', touchedInCurrentRound: false })],
    });
    expect(verdict.event).toBe('APPROVE');
    expect(verdict.blockingFindings).toHaveLength(0);
    expect(verdict.nonBlockingFindings).toHaveLength(1);
    expect(verdict.nonBlockingFindings[0]?.displayTitle).toMatch(/^\[Late-spotted R1 P2\] /);
  });

  it('keeps untouched R2 P2 blocking on bot-authored PRs', () => {
    const verdict = evaluateReviewVerdict({
      round: 2,
      isBotAuthor: true,
      projectOwner: 'isac322',
      findings: [makeFinding({ severity: 'P2', touchedInCurrentRound: false })],
    });
    expect(verdict.event).toBe('REQUEST_CHANGES');
    expect(verdict.blockingFindings).toHaveLength(1);
    expect(verdict.escalateToOwner).toBe(false);
  });

  it('always blocks on P0/P1 even if untouched in R2+, and escalates to @project_owner at R3', () => {
    const verdict = evaluateReviewVerdict({
      round: 3,
      isBotAuthor: false,
      projectOwner: 'isac322',
      findings: [makeFinding({ severity: 'P1', touchedInCurrentRound: false })],
    });
    expect(verdict.event).toBe('REQUEST_CHANGES');
    expect(verdict.blockingFindings).toHaveLength(1);
    expect(verdict.escalateToOwner).toBe(true);
    expect(verdict.escalationMention).toBe('@isac322');
  });

  it('detects clean merge/rebase carryover when sorted patch-id sets match', () => {
    expect(isCleanMergeOrRebaseCarryover(['p1', 'p2'], ['p2', 'p1'])).toBe(true);
    expect(isCleanMergeOrRebaseCarryover(['p1', 'p2'], ['p1', 'p3'])).toBe(false);
    expect(isCleanMergeOrRebaseCarryover([], [])).toBe(false);
  });
});
