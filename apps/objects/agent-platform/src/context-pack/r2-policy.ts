import { z } from 'zod';

export const FindingSeveritySchema = z.enum(['P0', 'P1', 'P2', 'P3']);
export type FindingSeverity = z.infer<typeof FindingSeveritySchema>;

export const FindingSideSchema = z.enum(['RIGHT', 'LEFT']);
export type FindingSide = z.infer<typeof FindingSideSchema>;

export const ReviewFindingSchema = z.object({
  id: z.string().min(1),
  lens: z.string().min(1),
  severity: FindingSeveritySchema,
  path: z.string().min(1).nullable(),
  line: z.number().int().positive().nullable(),
  side: FindingSideSchema.default('RIGHT'),
  title: z.string().min(1),
  evidence: z.string().min(1),
  suggestion: z.string().min(1),
  linkedThreadId: z.string().min(1).nullable().optional(),
});

export type ReviewFinding = z.infer<typeof ReviewFindingSchema>;

export const ThreadActionKindSchema = z.enum([
  'resolved_by_fix',
  'withdraw',
  'waive',
  'keep_open',
]);
export type ThreadActionKind = z.infer<typeof ThreadActionKindSchema>;

export const ThreadActionSchema = z.object({
  threadId: z.string().min(1),
  action: ThreadActionKindSchema,
  replyBody: z.string(),
  resolve: z.boolean(),
});

export type ThreadAction = z.infer<typeof ThreadActionSchema>;

export interface ClassifiedFinding {
  finding: ReviewFinding;
  fingerprint: string;
  blocking: boolean;
  suppressInlineCreation: boolean;
  displayTitle: string;
  policyNote: string;
}

export interface NormalizedThreadAction {
  threadId: string;
  action: ThreadActionKind;
  replyBody: string;
  resolve: boolean;
  fingerprint?: string;
}

export type ReviewEventDecision = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';

export interface LineRange {
  start: number;
  end: number;
}

export interface IncrementalDiffScope {
  available: boolean;
  changedFiles: string[];
  rightLinesByFile: Record<string, LineRange[]>;
  leftLinesByFile: Record<string, LineRange[]>;
}

export interface OpenBlockingThreadRef {
  threadId: string;
  fingerprint: string;
  path: string | null;
  line: number | null;
  severity: 'P0' | 'P1';
  title?: string;
  maintainerParticipated: boolean;
}

export interface EvaluateReviewVerdictInput {
  round: number;
  projectOwner: string;
  findings: ReviewFinding[];
  threadActions?: ThreadAction[];
  openBlockingThreads?: OpenBlockingThreadRef[];
  priorThreadlessBlockingFingerprints?: string[];
  waivedFingerprints?: string[];
  incrementalScope?: IncrementalDiffScope;
  ownerNotified?: boolean;
  blockingThresholdForEscalation?: number;
}

export interface EvaluatedReviewVerdict {
  event: ReviewEventDecision;
  blockingFindings: ClassifiedFinding[];
  nonBlockingFindings: ClassifiedFinding[];
  threadActions: NormalizedThreadAction[];
  remainingOpenThreadIds: string[];
  suppressedWaivedFingerprints: string[];
  escalateToOwner: boolean;
  escalationMention?: string;
}

/**
 * Computes a deterministic 12-hex finding fingerprint using pure JS FNV-1a
 * (safe for Temporal workflow isolates as well as Node activities).
 */
export function computeFindingFingerprint(
  filePath: string | null,
  lens: string,
  idOrTitle: string,
): string {
  const normPath = (filePath ?? '(pr)').trim();
  const normLens = lens.trim().toLowerCase();
  const normKey = idOrTitle
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  const raw = `${normPath}|${normLens}|${normKey}`;

  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= (ch + i) & 0xff;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  const part1 = h1.toString(16).padStart(8, '0');
  const part2 = (h2 >>> 16).toString(16).padStart(4, '0');
  return `${part1}${part2}`;
}

export function formatFindingMarker(params: {
  id: string;
  fingerprint: string;
  severity: FindingSeverity;
  blocking: boolean;
}): string {
  const safeId = params.id.replace(/[\s<>]/g, '_');
  const safeFp = params.fingerprint.replace(/[\s<>]/g, '_');
  return `<!-- haechi:finding id=${safeId} fp=${safeFp} severity=${params.severity} blocking=${params.blocking ? '1' : '0'} -->`;
}

export function formatWaivedMarker(fingerprint: string): string {
  return `<!-- agent-platform:waived:${fingerprint.replace(/[\s<>]/g, '_')} -->`;
}

export interface ParsedFindingMarker {
  id: string;
  fingerprint: string;
  severity?: FindingSeverity;
  blocking?: boolean;
}

const FINDING_MARKER_RE =
  /<!--\s*haechi:finding\s+id=([^\s]+)\s+fp=([^\s]+)(?:\s+severity=(P[0-3]))?(?:\s+blocking=([01]))?\s*-->/g;
const WAIVED_MARKER_RE = /<!--\s*agent-platform:waived:([^\s>]+)\s*-->/g;

export function extractFindingMarkers(body: string): ParsedFindingMarker[] {
  const out: ParsedFindingMarker[] = [];
  for (const match of body.matchAll(FINDING_MARKER_RE)) {
    out.push({
      id: match[1]!,
      fingerprint: match[2]!,
      severity: match[3] as FindingSeverity | undefined,
      blocking: match[4] !== undefined ? match[4] === '1' : undefined,
    });
  }
  return out;
}

export function extractWaivedFingerprints(body: string): string[] {
  const out: string[] = [];
  for (const match of body.matchAll(WAIVED_MARKER_RE)) {
    if (match[1]) out.push(match[1]);
  }
  return out;
}

export function isFindingInIncrementalDiff(
  finding: Pick<ReviewFinding, 'path' | 'line' | 'side'>,
  scope?: IncrementalDiffScope,
): boolean {
  if (!scope || !scope.available) {
    return true;
  }
  if (!finding.path) {
    return false;
  }
  if (!scope.changedFiles.includes(finding.path)) {
    return false;
  }
  if (finding.line === null) {
    return true;
  }
  const map = finding.side === 'LEFT' ? scope.leftLinesByFile : scope.rightLinesByFile;
  const ranges = map[finding.path] ?? [];
  if (ranges.length === 0) {
    // Allow file-level match only when line ranges for the opposite side were touched (e.g., deletion).
    const otherMap = finding.side === 'LEFT' ? scope.rightLinesByFile : scope.leftLinesByFile;
    return (otherMap[finding.path]?.length ?? 0) > 0;
  }
  // 1-line slack handles hunk boundary anchor adjustments cleanly.
  return ranges.some((r) => finding.line! >= r.start - 1 && finding.line! <= r.end + 1);
}

/**
 * Evaluates review findings and GitHub thread lifecycle actions:
 * - Only P0 and P1 block merge (`REQUEST_CHANGES`). P2/P3 are non-blocking advisory.
 * - Maintainer-waived fingerprints deterministically suppress re-raising non-P0 blockers.
 * - On Round 2+, newly surfaced P1s outside the incremental PR diff and unrelated to open
 *   threads are demoted to `[Late-spotted R1 P1]` advisory so goalposts do not drift.
 * - Unresolved existing blocking threads keep the PR blocked without spawning duplicate threads.
 * - Never halts on hold; emits a single `@projectOwner` mention once at or past round threshold.
 */
export function evaluateReviewVerdict(input: EvaluateReviewVerdictInput): EvaluatedReviewVerdict {
  const escalateRoundThreshold = input.blockingThresholdForEscalation ?? 3;
  const waivedSet = new Set(input.waivedFingerprints ?? []);
  const openThreads = input.openBlockingThreads ?? [];
  const openThreadById = new Map(openThreads.map((t) => [t.threadId, t]));
  const closedThreadIds = new Set<string>();
  const normalizedActions: NormalizedThreadAction[] = [];
  const seenActionThreads = new Set<string>();

  for (const rawAction of input.threadActions ?? []) {
    if (seenActionThreads.has(rawAction.threadId)) {
      continue;
    }
    seenActionThreads.add(rawAction.threadId);
    const thread = openThreadById.get(rawAction.threadId);
    let action = rawAction.action;

    // Only verified maintainers may authorize a waive; untrusted author requests stay open.
    if (action === 'waive' && (!thread || !thread.maintainerParticipated)) {
      action = 'keep_open';
    }

    const resolve = action !== 'keep_open';
    if (resolve && thread) {
      closedThreadIds.add(thread.threadId);
      if (action === 'waive') {
        waivedSet.add(thread.fingerprint);
      }
    }

    normalizedActions.push({
      threadId: rawAction.threadId,
      action,
      replyBody: rawAction.action === 'waive' && action === 'keep_open' ? '' : rawAction.replyBody.trim(),
      resolve,
      fingerprint: thread?.fingerprint,
    });
  }

  const activeOpenThreads = openThreads.filter((t) => !closedThreadIds.has(t.threadId));
  const activeOpenThreadIds = new Set(activeOpenThreads.map((t) => t.threadId));
  const activeOpenFingerprints = new Set(activeOpenThreads.map((t) => t.fingerprint));
  const priorThreadlessBlockingSet = new Set(input.priorThreadlessBlockingFingerprints ?? []);

  const blockingFindings: ClassifiedFinding[] = [];
  const nonBlockingFindings: ClassifiedFinding[] = [];
  const suppressedWaivedFingerprints: string[] = [];

  for (const finding of input.findings) {
    const fingerprint = computeFindingFingerprint(
      finding.path,
      finding.lens,
      finding.title || finding.id,
    );
    const linkedOpen =
      Boolean(
        finding.linkedThreadId &&
          (activeOpenThreadIds.has(finding.linkedThreadId) || closedThreadIds.has(finding.linkedThreadId)),
      ) || priorThreadlessBlockingSet.has(fingerprint);

    if (finding.severity === 'P2' || finding.severity === 'P3') {
      nonBlockingFindings.push({
        finding,
        fingerprint,
        blocking: false,
        suppressInlineCreation: true,
        displayTitle: finding.title,
        policyNote: `${finding.severity} advisory only`,
      });
      continue;
    }

    // Waived fingerprints deterministically suppress re-raising P1 (P0 always blocks).
    if (finding.severity === 'P1' && waivedSet.has(fingerprint)) {
      suppressedWaivedFingerprints.push(fingerprint);
      continue;
    }

    // If linked to an open thread that is now closed/resolved in this round, skip re-opening.
    if (finding.linkedThreadId && closedThreadIds.has(finding.linkedThreadId)) {
      continue;
    }

    if (
      finding.severity === 'P1' &&
      input.round > 1 &&
      input.incrementalScope?.available &&
      !linkedOpen &&
      !isFindingInIncrementalDiff(finding, input.incrementalScope)
    ) {
      const prefixed = finding.title.startsWith('[Late-spotted R1 P1]')
        ? finding.title
        : `[Late-spotted R1 P1] ${finding.title}`;
      nonBlockingFindings.push({
        finding,
        fingerprint,
        blocking: false,
        suppressInlineCreation: true,
        displayTitle: prefixed,
        policyNote: 'Round 2+ P1 outside incremental diff demoted to non-blocking advisory',
      });
      continue;
    }

    const matchesExistingOpenThread =
      Boolean(finding.linkedThreadId && activeOpenThreadIds.has(finding.linkedThreadId)) ||
      activeOpenFingerprints.has(fingerprint);

    blockingFindings.push({
      finding,
      fingerprint,
      blocking: true,
      suppressInlineCreation: matchesExistingOpenThread,
      displayTitle: finding.title,
      policyNote: `${finding.severity} blocks merge`,
    });
  }

  const remainingOpenThreadIds = activeOpenThreads.map((t) => t.threadId);
  const hasBlockers = blockingFindings.length > 0 || remainingOpenThreadIds.length > 0;
  const escalateToOwner =
    hasBlockers && input.round >= escalateRoundThreshold && !(input.ownerNotified ?? false);

  return {
    event: hasBlockers ? 'REQUEST_CHANGES' : 'APPROVE',
    blockingFindings,
    nonBlockingFindings,
    threadActions: normalizedActions,
    remainingOpenThreadIds,
    suppressedWaivedFingerprints,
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
