export type ReviewTier = 'fast' | 'deep';
export type ReviewReasoningEffort = 'medium' | 'high';

export interface ReviewTierDecision {
  tier: ReviewTier;
  reasoningEffort: ReviewReasoningEffort;
  enableCodeGraph: boolean;
  triggers: string[];
}

export interface ReviewTierInput {
  changedFiles: string[];
  additions: number;
  deletions: number;
  diffText?: string;
}

const LOCK_OR_DOC_PATTERNS = [
  /(?:^|\/)pnpm-lock\.yaml$/,
  /(?:^|\/)package-lock\.json$/,
  /(?:^|\/)yarn\.lock$/,
  /(?:^|\/)bun\.lockb?$/,
  /(?:^|\/)Cargo\.lock$/,
  /(?:^|\/)go\.sum$/,
  /(?:^|\/)uv\.lock$/,
  /(?:^|\/)poetry\.lock$/,
];

const DOC_ONLY_PATTERNS = [
  /\.md$/i,
  /(?:^|\/)LICENSE(?:\.[^/]+)?$/i,
];

const HIGH_RISK_PATH_RE =
  /(?:^|\/)(?:auth|security|crypto|rbac|policy|network-policy|migration|migrations|sql|csi|nvme|zfs|dbus|kwin|compositor|ffi|unsafe)(?:[\/._-]|$)/i;

const CONCURRENCY_DIFF_RE =
  /\b(?:Mutex|RwLock|Semaphore|tokio::spawn|select!|CancellationToken|AbortController|signal\.Notify|SIGTERM|SIGKILL|flock|Atomic(?:Bool|Usize|U64|I64))\b/;

const SECURITY_INJECTION_DIFF_RE =
  /\b(?:unsafe\s*\{|execFile|execSync|child_process|Command::new|eval\(|dangerouslySetInnerHTML|raw_sql|seccomp|AppArmor|SELinux)\b/;

const MATH_GEOMETRY_DIFF_RE =
  /\b(?:scale_factor|pixel_ratio|HiDPI|bounding_box|fractional|resample)\b/;

export function isLockfilePath(filePath: string): boolean {
  return LOCK_OR_DOC_PATTERNS.some((re) => re.test(filePath));
}

export function isDocOrLockfilePath(filePath: string): boolean {
  return isLockfilePath(filePath) || DOC_ONLY_PATTERNS.some((re) => re.test(filePath));
}

export function classifyPrReviewTier(input: ReviewTierInput): ReviewTierDecision {
  const codeFiles = input.changedFiles.filter((f) => !isDocOrLockfilePath(f));
  if (codeFiles.length === 0) {
    return {
      tier: 'fast',
      reasoningEffort: 'medium',
      enableCodeGraph: false,
      triggers: [],
    };
  }

  const triggers: string[] = [];

  if (codeFiles.length >= 10 || input.additions + input.deletions >= 400) {
    triggers.push('large-diff');
  }
  if (codeFiles.some((f) => HIGH_RISK_PATH_RE.test(f))) {
    triggers.push('high-risk-path');
  }

  if (input.diffText) {
    const addedLines = input.diffText
      .split('\n')
      .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
      .join('\n');

    if (CONCURRENCY_DIFF_RE.test(addedLines)) {
      triggers.push('concurrency');
    }
    if (SECURITY_INJECTION_DIFF_RE.test(addedLines)) {
      triggers.push('security-injection');
    }
    if (MATH_GEOMETRY_DIFF_RE.test(addedLines)) {
      triggers.push('math-geometry');
    }
  }

  if (triggers.length > 0) {
    return {
      tier: 'deep',
      reasoningEffort: 'high',
      enableCodeGraph: true,
      triggers,
    };
  }

  return {
    tier: 'fast',
    reasoningEffort: 'medium',
    enableCodeGraph: false,
    triggers: [],
  };
}
