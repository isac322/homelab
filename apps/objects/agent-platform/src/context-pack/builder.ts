import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { RepoProfile } from '../config/profiles.js';

const execFileAsync = promisify(execFile);

/**
 * Temporal workflow payloads above 64 KiB must be spilled to VersityGW S3 and passed by URI + SHA-256.
 */
export const TEMPORAL_INLINE_PAYLOAD_LIMIT_BYTES = 64 * 1024;

export interface ArtifactRef {
  uri: string;
  sha256: string;
  bytes: number;
}

export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  header: string;
  patchText: string;
}

export interface ChangedFileSummary {
  path: string;
  addedLines: number;
  deletedLines: number;
  hunks: DiffHunk[];
  visualMatch: boolean;
}

export interface CallerReference {
  symbol: string;
  file: string;
  line: number;
  snippet: string;
}

export interface FileExcerpt {
  path: string;
  startLine: number;
  endLine: number;
  content: string;
}

export interface ContextPack {
  repo: string;
  prNumber: number;
  baseSha: string;
  headSha: string;
  changedFiles: ChangedFileSummary[];
  changedSymbols: string[];
  callerTable: CallerReference[];
  excerpts: FileExcerpt[];
  visualChanged: boolean;
  totalBytes: number;
  sha256: string;
  spilloverRequired: boolean;
  artifactRef?: ArtifactRef;
}

export interface BuildContextPackOptions {
  repoRoot: string;
  profile: RepoProfile;
  prNumber: number;
  baseSha: string;
  headSha: string;
  unifiedDiff: string;
  maxExcerptLinesPerFile?: number;
  maxCallersPerSymbol?: number;
  s3SpilloverBaseUri?: string;
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '___DOUBLE_STAR___')
    .replace(/\*/g, '[^/]*')
    .replace(/___DOUBLE_STAR___/g, '.*');
  return new RegExp(`^${escaped}$`);
}

export function matchesAnyVisualPath(filePath: string, patterns: string[]): boolean {
  const normalized = filePath.replace(/^\/+/, '');
  return patterns.some((pattern) => globToRegExp(pattern).test(normalized));
}

/**
 * Parses unified git diff output into structured per-file hunk summaries without running any LLM turn.
 */
export function parseUnifiedDiff(
  unifiedDiff: string,
  visualPatterns: string[] = [],
): ChangedFileSummary[] {
  const files: ChangedFileSummary[] = [];
  const lines = unifiedDiff.split('\n');
  let current: ChangedFileSummary | null = null;
  let currentHunk: DiffHunk | null = null;
  let hunkLines: string[] = [];

  const flushHunk = (): void => {
    if (current && currentHunk) {
      currentHunk.patchText = hunkLines.join('\n');
      current.hunks.push(currentHunk);
    }
    currentHunk = null;
    hunkLines = [];
  };

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      flushHunk();
      if (current) files.push(current);
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      const filePath = match?.[2] ?? 'unknown';
      current = {
        path: filePath,
        addedLines: 0,
        deletedLines: 0,
        hunks: [],
        visualMatch: matchesAnyVisualPath(filePath, visualPatterns),
      };
      continue;
    }

    if (line.startsWith('+++ b/')) {
      if (current) {
        const filePath = line.slice('+++ b/'.length).trim();
        if (filePath !== '/dev/null') {
          current.path = filePath;
          current.visualMatch = matchesAnyVisualPath(filePath, visualPatterns);
        }
      }
      continue;
    }

    if (line.startsWith('@@ ')) {
      flushHunk();
      const hunkMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
      if (hunkMatch) {
        currentHunk = {
          oldStart: Number.parseInt(hunkMatch[1] ?? '0', 10),
          oldLines: Number.parseInt(hunkMatch[2] ?? '1', 10),
          newStart: Number.parseInt(hunkMatch[3] ?? '0', 10),
          newLines: Number.parseInt(hunkMatch[4] ?? '1', 10),
          header: (hunkMatch[5] ?? '').trim(),
          patchText: '',
        };
        hunkLines = [line];
      }
      continue;
    }

    if (current && currentHunk) {
      hunkLines.push(line);
      if (line.startsWith('+') && !line.startsWith('+++')) {
        current.addedLines += 1;
      } else if (line.startsWith('-') && !line.startsWith('---')) {
        current.deletedLines += 1;
      }
    }
  }

  flushHunk();
  if (current) files.push(current);
  return files;
}

const SYMBOL_REGEXES = [
  /(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/g,
  /(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_][A-Za-z0-9_]*)/g,
  /(?:def|class|struct|enum|trait|interface|type)\s+([A-Za-z_][A-Za-z0-9_]*)/g,
  /func\s+(?:\([^)]+\)\s+)?([A-Za-z_][A-Za-z0-9_]*)/g,
];

export function extractChangedSymbols(files: ChangedFileSummary[]): string[] {
  const symbols = new Set<string>();

  for (const file of files) {
    for (const hunk of file.hunks) {
      const scanText = `${hunk.header}\n${hunk.patchText}`;
      for (const baseRegex of SYMBOL_REGEXES) {
        const regex = new RegExp(baseRegex.source, baseRegex.flags);
        let match: RegExpExecArray | null;
        while ((match = regex.exec(scanText)) !== null) {
          const name = match[1];
          if (name && name.length >= 3) {
            symbols.add(name);
          }
        }
      }
    }
  }

  return [...symbols].slice(0, 20);
}

async function findCallersWithRipgrep(
  repoRoot: string,
  symbols: string[],
  maxCallersPerSymbol: number,
): Promise<CallerReference[]> {
  const results: CallerReference[] = [];

  for (const symbol of symbols) {
    try {
      const { stdout } = await execFileAsync(
        'rg',
        [
          '--no-heading',
          '--line-number',
          '--word-regexp',
          '--max-count',
          String(maxCallersPerSymbol),
          symbol,
          '.',
        ],
        { cwd: repoRoot, maxBuffer: 512 * 1024 },
      );

      for (const line of stdout.split('\n')) {
        if (!line.trim()) continue;
        const firstColon = line.indexOf(':');
        const secondColon = firstColon === -1 ? -1 : line.indexOf(':', firstColon + 1);
        if (firstColon === -1 || secondColon === -1) continue;

        const file = line.slice(0, firstColon).replace(/^\.\//, '');
        const lineNum = Number.parseInt(line.slice(firstColon + 1, secondColon), 10);
        const snippet = line.slice(secondColon + 1).trim().slice(0, 200);
        if (!Number.isNaN(lineNum)) {
          results.push({ symbol, file, line: lineNum, snippet });
        }
      }
    } catch {
      // `rg` exits 1 when there are zero matches or if a file disappears; skip gracefully.
    }
  }

  return results;
}

async function readBoundedExcerpt(
  repoRoot: string,
  file: ChangedFileSummary,
  maxLines: number,
): Promise<FileExcerpt | null> {
  const resolvedRoot = path.resolve(repoRoot);
  const targetPath = path.resolve(resolvedRoot, file.path);
  if (targetPath !== resolvedRoot && !targetPath.startsWith(`${resolvedRoot}${path.sep}`)) {
    return null;
  }

  try {
    const content = await fs.readFile(targetPath, 'utf8');
    const lines = content.split('\n');
    const firstHunkLine = file.hunks[0]?.newStart ?? 1;
    const contextRadius = Math.floor(maxLines / 2);
    const startLine = Math.max(1, firstHunkLine - contextRadius);
    const endLine = Math.min(lines.length, startLine + maxLines - 1);
    return {
      path: file.path,
      startLine,
      endLine,
      content: lines.slice(startLine - 1, endLine).join('\n'),
    };
  } catch {
    return null;
  }
}

/**
 * Deterministic Step-1 Context Pack builder (0 LLM turns).
 * Pre-computes changed files, caller references via `rg`, visual path matches, bounded excerpts,
 * and signals S3 spillover whenever the serialized pack exceeds 64 KiB.
 */
export async function buildContextPack(options: BuildContextPackOptions): Promise<ContextPack> {
  const maxExcerptLines = options.maxExcerptLinesPerFile ?? 120;
  const maxCallersPerSymbol = options.maxCallersPerSymbol ?? 5;

  const changedFiles = parseUnifiedDiff(options.unifiedDiff, options.profile.visualPaths);
  const changedSymbols = extractChangedSymbols(changedFiles);
  const callerTable = await findCallersWithRipgrep(
    options.repoRoot,
    changedSymbols,
    maxCallersPerSymbol,
  );

  const excerpts: FileExcerpt[] = [];
  for (const file of changedFiles.slice(0, 12)) {
    const excerpt = await readBoundedExcerpt(options.repoRoot, file, maxExcerptLines);
    if (excerpt) {
      excerpts.push(excerpt);
    }
  }

  const basePack = {
    repo: options.profile.repo,
    prNumber: options.prNumber,
    baseSha: options.baseSha,
    headSha: options.headSha,
    changedFiles,
    changedSymbols,
    callerTable,
    excerpts,
    visualChanged: changedFiles.some((f) => f.visualMatch),
  };

  const serialized = JSON.stringify(basePack);
  const bytes = Buffer.byteLength(serialized, 'utf8');
  const sha256 = crypto.createHash('sha256').update(serialized).digest('hex');
  const spilloverRequired = bytes > TEMPORAL_INLINE_PAYLOAD_LIMIT_BYTES;

  const pack: ContextPack = {
    ...basePack,
    totalBytes: bytes,
    sha256,
    spilloverRequired,
  };

  if (spilloverRequired && options.s3SpilloverBaseUri) {
    const baseUri = options.s3SpilloverBaseUri.replace(/\/+$/, '');
    pack.artifactRef = {
      uri: `${baseUri}/${options.profile.repo}/pr-${options.prNumber}/${options.headSha}/context-pack.json`,
      sha256,
      bytes,
    };
  }

  return pack;
}
