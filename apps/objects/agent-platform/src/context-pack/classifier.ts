import type { RepoProfile } from '../config/profiles.js';
import type { ModelScope } from '../config/models.js';

export type DependabotTier = 'D0' | 'D1' | 'D2';

export interface DependencyUpdate {
  name: string;
  fromVersion?: string;
  toVersion?: string;
  updateType?: 'patch' | 'minor' | 'major' | 'unknown';
}

export interface DependabotInput {
  isDependabot: boolean;
  title?: string;
  changedFiles: string[];
  hasCodeChanges: boolean;
  updates: DependencyUpdate[];
}

export interface DependabotClassification {
  tier: DependabotTier;
  modelScope: ModelScope | null;
  requireIsolatedProbe: boolean;
  autoApproveEligible: boolean;
  reasons: string[];
}

export type PrChangeKind = 'docs_prose' | 'code' | 'mixed';

const LOCKFILE_SUFFIXES = [
  'Cargo.lock',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'poetry.lock',
  'uv.lock',
  'go.sum',
  'flake.lock',
];

const DOCS_PROSE_EXTENSIONS = new Set([
  '.md',
  '.mdx',
  '.txt',
  '.rst',
  '.adoc',
]);

function isLockfile(filePath: string): boolean {
  const base = filePath.split('/').pop() ?? filePath;
  return LOCKFILE_SUFFIXES.includes(base);
}

function isManifestFile(filePath: string): boolean {
  const base = filePath.split('/').pop() ?? filePath;
  return (
    base === 'Cargo.toml' ||
    base === 'package.json' ||
    base === 'pyproject.toml' ||
    base === 'go.mod' ||
    base === 'requirements.txt'
  );
}

export function isDependencyFile(filePath: string): boolean {
  return isLockfile(filePath) || isManifestFile(filePath);
}

function isDocsProseFile(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('/license') || lower === 'license') {
    return true;
  }
  const dotIdx = lower.lastIndexOf('.');
  if (dotIdx === -1) {
    return false;
  }
  return DOCS_PROSE_EXTENSIONS.has(lower.slice(dotIdx));
}

function parseSemverMajor(version?: string): number | null {
  if (!version) return null;
  const cleaned = version.trim().replace(/^[^0-9]*/, '');
  const match = /^(\d+)/.exec(cleaned);
  return match && match[1] !== undefined ? Number.parseInt(match[1], 10) : null;
}

function inferUpdateType(update: DependencyUpdate): 'patch' | 'minor' | 'major' | 'unknown' {
  if (update.updateType && update.updateType !== 'unknown') {
    return update.updateType;
  }
  const fromMajor = parseSemverMajor(update.fromVersion);
  const toMajor = parseSemverMajor(update.toVersion);
  if (fromMajor !== null && toMajor !== null && toMajor > fromMajor) {
    return 'major';
  }
  // Pre-1.0 0.x -> 0.y minor bumps can carry breaking API/macro changes in Rust/Cargo.
  if (fromMajor === 0 && toMajor === 0 && update.fromVersion && update.toVersion) {
    const fMinor = update.fromVersion.split('.')[1];
    const tMinor = update.toVersion.split('.')[1];
    if (fMinor && tMinor && fMinor !== tMinor) {
      return 'major';
    }
  }
  if (update.fromVersion && update.toVersion) {
    return 'minor';
  }
  return 'unknown';
}

/**
 * Normalizes dependency matching so crate/package prefixes or subpath names match profile highRiskDependencies.
 */
function matchesHighRiskDep(depName: string, highRisk: string[]): boolean {
  const needle = depName.toLowerCase();
  return highRisk.some((entry) => {
    const target = entry.toLowerCase();
    return (
      needle === target ||
      needle.startsWith(`${target}-`) ||
      needle.startsWith(`${target}/`) ||
      needle.startsWith(`@${target}/`)
    );
  });
}

/**
 * Classifies Dependabot PRs into D0 (lockfile-only patch), D1 (standard minor), or D2 (major / high-risk dependency like sqlx).
 */
export function classifyDependabotPr(
  input: DependabotInput,
  profile: RepoProfile,
): DependabotClassification {
  if (!input.isDependabot) {
    return {
      tier: 'D2',
      modelScope: 'core_review',
      requireIsolatedProbe: false,
      autoApproveEligible: false,
      reasons: ['Not a Dependabot PR'],
    };
  }

  const reasons: string[] = [];
  const onlyLockfiles =
    input.changedFiles.length > 0 && input.changedFiles.every(isLockfile) && !input.hasCodeChanges;
  const onlyManifestAndLock =
    input.changedFiles.length > 0 &&
    input.changedFiles.every((f) => isLockfile(f) || isManifestFile(f)) &&
    !input.hasCodeChanges;

  const highRiskHits = input.updates
    .filter((u) => matchesHighRiskDep(u.name, profile.highRiskDependencies))
    .map((u) => u.name);

  if (highRiskHits.length > 0) {
    reasons.push(`High-risk dependency update: ${highRiskHits.join(', ')}`);
  }

  const majorHits = input.updates
    .filter((u) => inferUpdateType(u) === 'major')
    .map((u) => u.name);

  if (majorHits.length > 0) {
    reasons.push(`Major or 0.x breaking update: ${majorHits.join(', ')}`);
  }

  if (input.hasCodeChanges) {
    reasons.push('PR modifies source/config files beyond dependency manifests');
  }

  if (highRiskHits.length > 0 || majorHits.length > 0 || input.hasCodeChanges) {
    return {
      tier: 'D2',
      modelScope: 'dependabot_d2',
      requireIsolatedProbe: true,
      autoApproveEligible: false,
      reasons,
    };
  }

  if (onlyLockfiles && input.updates.every((u) => inferUpdateType(u) === 'patch' || inferUpdateType(u) === 'unknown')) {
    return {
      tier: 'D0',
      modelScope: null,
      requireIsolatedProbe: false,
      autoApproveEligible: true,
      reasons: ['Lockfile-only patch bump with no high-risk dependencies'],
    };
  }

  if (onlyManifestAndLock || onlyLockfiles) {
    return {
      tier: 'D1',
      modelScope: 'dependabot_d1',
      requireIsolatedProbe: false,
      autoApproveEligible: false,
      reasons: ['Non-major, non-high-risk dependency manifest/lockfile update'],
    };
  }

  return {
    tier: 'D2',
    modelScope: 'dependabot_d2',
    requireIsolatedProbe: true,
    autoApproveEligible: false,
    reasons: ['Unclassified files modified by Dependabot'],
  };
}

/**
 * Checks whether two commits share the exact same set of `git patch-id`s (clean merge or rebase without conflict edits).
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

export function classifyPrChangeKind(changedFiles: string[]): PrChangeKind {
  if (changedFiles.length === 0) {
    return 'code';
  }
  const docsCount = changedFiles.filter(isDocsProseFile).length;
  if (docsCount === changedFiles.length) {
    return 'docs_prose';
  }
  if (docsCount === 0) {
    return 'code';
  }
  return 'mixed';
}
