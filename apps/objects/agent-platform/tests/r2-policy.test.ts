import { describe, expect, it } from 'vitest';
import {
  computeFindingFingerprint,
  evaluateReviewVerdict,
  extractFindingMarkers,
  extractWaivedFingerprints,
  formatFindingMarker,
  formatWaivedMarker,
  isCleanMergeOrRebaseCarryover,
  type ReviewFinding,
} from '../src/context-pack/r2-policy.js';

function makeFinding(overrides: Partial<ReviewFinding> = {}): ReviewFinding {
  return {
    id: 'f-1',
    lens: 'correctness',
    severity: 'P1',
    path: 'src/lib.rs',
    line: 42,
    side: 'RIGHT',
    title: 'Missing edge guard',
    evidence: 'Null or empty value reaches parser',
    suggestion: 'Validate before parse',
    linkedThreadId: null,
    ...overrides,
  };
}

describe('P0/P1 Policy, Anti-Goalpost Demotion & Thread Actions', () => {
  it('keeps P2 and P3 strictly non-blocking advisory across all rounds', () => {
    const r1 = evaluateReviewVerdict({
      round: 1,
      projectOwner: 'isac322',
      findings: [
        makeFinding({ id: 'p2', severity: 'P2' }),
        makeFinding({ id: 'p3', severity: 'P3', path: null, line: null }),
      ],
    });
    expect(r1.event).toBe('APPROVE');
    expect(r1.blockingFindings).toHaveLength(0);
    expect(r1.nonBlockingFindings).toHaveLength(2);
    expect(r1.escalateToOwner).toBe(false);
  });

  it('demotes newly surfaced R2+ P1 outside incremental diff to advisory while blocking incremental P1 and any P0', () => {
    const verdict = evaluateReviewVerdict({
      round: 2,
      projectOwner: 'isac322',
      incrementalScope: {
        available: true,
        changedFiles: ['src/new.rs'],
        rightLinesByFile: { 'src/new.rs': [{ start: 10, end: 25 }] },
        leftLinesByFile: {},
      },
      findings: [
        makeFinding({ id: 'untouched-p1', severity: 'P1', path: 'src/old.rs', line: 50 }),
        makeFinding({ id: 'inc-p1', severity: 'P1', path: 'src/new.rs', line: 15 }),
        makeFinding({ id: 'untouched-p0', severity: 'P0', path: 'src/auth.rs', line: 8 }),
      ],
    });

    expect(verdict.event).toBe('REQUEST_CHANGES');
    expect(verdict.blockingFindings.map((f) => f.finding.id)).toEqual(['inc-p1', 'untouched-p0']);
    expect(verdict.nonBlockingFindings.map((f) => f.finding.id)).toEqual(['untouched-p1']);
    expect(verdict.nonBlockingFindings[0]?.displayTitle).toMatch(/^\[Late-spotted R1 P1\] /);
  });

  it('deterministically suppresses waived P1 findings while still blocking P0', () => {
    const f1 = makeFinding({ id: 'f-waive', severity: 'P1', title: 'Forward-only migration' });
    const fp = computeFindingFingerprint(f1.path, f1.lens, f1.title);
    const p0 = makeFinding({ id: 'f-p0', severity: 'P0', title: 'SQL injection' });
    const p0Fp = computeFindingFingerprint(p0.path, p0.lens, p0.title);

    const verdict = evaluateReviewVerdict({
      round: 3,
      projectOwner: 'isac322',
      waivedFingerprints: [fp, p0Fp],
      findings: [f1, p0],
    });

    expect(verdict.suppressedWaivedFingerprints).toEqual([fp]);
    expect(verdict.blockingFindings.map((f) => f.finding.id)).toEqual(['f-p0']);
  });

  it('blocks unauthorized non-maintainer waive attempts and keeps unresolved open threads blocking', () => {
    const fp = computeFindingFingerprint('src/lib.rs', 'correctness', 'Leak');
    const verdict = evaluateReviewVerdict({
      round: 2,
      projectOwner: 'isac322',
      openBlockingThreads: [
        {
          threadId: 'PRRT_unauth',
          fingerprint: fp,
          maintainerParticipated: false,
        },
      ],
      threadActions: [
        {
          threadId: 'PRRT_unauth',
          action: 'waive',
          replyBody: 'Author said accept risk',
          resolve: true,
        },
        {
          threadId: 'PRRT_contrib_q',
          action: 'keep_open',
          replyBody: 'Here is why this still fails on null input.',
          resolve: false,
        },
      ],
      findings: [makeFinding({ id: 'dup', title: 'Leak', linkedThreadId: 'PRRT_unauth' })],
    });

    expect(verdict.threadActions[0]?.action).toBe('keep_open');
    expect(verdict.threadActions[0]?.resolve).toBe(false);
    expect(verdict.threadActions[0]?.replyBody).toBe('');
    expect(verdict.threadActions[1]?.replyBody).toBe('Here is why this still fails on null input.');
    expect(verdict.remainingOpenThreadIds).toEqual(['PRRT_unauth']);
    expect(verdict.blockingFindings[0]?.suppressInlineCreation).toBe(true);
    expect(verdict.event).toBe('REQUEST_CHANGES');
  });

  it('keeps prior threadless P1 blockers blocking in R2+ instead of demoting them as late-spotted', () => {
    const f = makeFinding({ id: 'tl-1', path: null, line: null, title: 'Missing PR migration note' });
    const fp = computeFindingFingerprint(f.path, f.lens, f.title);
    const verdict = evaluateReviewVerdict({
      round: 2,
      projectOwner: 'isac322',
      priorThreadlessBlockingFingerprints: [fp],
      incrementalScope: {
        available: true,
        changedFiles: ['src/other.rs'],
        rightLinesByFile: { 'src/other.rs': [{ start: 1, end: 5 }] },
        leftLinesByFile: {},
      },
      findings: [f],
    });
    expect(verdict.event).toBe('REQUEST_CHANGES');
    expect(verdict.blockingFindings.map((x) => x.finding.id)).toEqual(['tl-1']);
    expect(verdict.nonBlockingFindings).toHaveLength(0);
  });

  it('emits @projectOwner mention at round >= 3 at most once per PR', () => {
    const first = evaluateReviewVerdict({
      round: 3,
      projectOwner: 'isac322',
      ownerNotified: false,
      findings: [makeFinding({ severity: 'P1' })],
    });
    expect(first.escalateToOwner).toBe(true);
    expect(first.escalationMention).toBe('@isac322');

    const second = evaluateReviewVerdict({
      round: 4,
      projectOwner: 'isac322',
      ownerNotified: true,
      findings: [makeFinding({ severity: 'P1' })],
    });
    expect(second.escalateToOwner).toBe(false);
    expect(second.escalationMention).toBeUndefined();
  });

  it('round-trips finding and waived markers cleanly', () => {
    const marker = formatFindingMarker({
      id: 'f-1',
      fingerprint: 'aabbcc112233',
      severity: 'P1',
      blocking: true,
    });
    const waived = formatWaivedMarker('aabbcc112233');
    expect(extractFindingMarkers(`hello\n${marker}`)).toEqual([
      { id: 'f-1', fingerprint: 'aabbcc112233', severity: 'P1', blocking: true },
    ]);
    expect(extractWaivedFingerprints(`ok\n${waived}`)).toEqual(['aabbcc112233']);
  });

  it('detects clean merge/rebase carryover when sorted patch-id sets match', () => {
    expect(isCleanMergeOrRebaseCarryover(['p1', 'p2'], ['p2', 'p1'])).toBe(true);
    expect(isCleanMergeOrRebaseCarryover(['p1', 'p2'], ['p1', 'p3'])).toBe(false);
    expect(isCleanMergeOrRebaseCarryover([], [])).toBe(false);
  });

  it('drops threadActions targeting human-owned threads outside ownOpenThreadIds', () => {
    const verdict = evaluateReviewVerdict({
      round: 2,
      projectOwner: 'isac322',
      findings: [],
      ownOpenThreadIds: ['PRRT_own'],
      openBlockingThreads: [{ threadId: 'PRRT_own', fingerprint: 'fp-own', maintainerParticipated: true }],
      threadActions: [
        { threadId: 'PRRT_own', action: 'resolved_by_fix', replyBody: 'Fixed.', resolve: true },
        { threadId: 'PRRT_human', action: 'resolved_by_fix', replyBody: 'Resolving human thread.', resolve: true },
      ],
    });
    expect(verdict.threadActions.map((a) => a.threadId)).toEqual(['PRRT_own']);
    expect(verdict.event).toBe('APPROVE');
  });
});
