import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { tool } from '@openai/agents';
import { z } from 'zod';

const execFileAsync = promisify(execFile);

export const MAX_RECALLS_PER_LENS = 3;
export const DEFAULT_MAX_FILE_BYTES = 48 * 1024;
export const DEFAULT_MAX_TOOL_OUTPUT_BYTES = 32 * 1024;

export interface HindsightRecallHit {
  id?: string;
  content: string;
  tags?: string[];
  referencedPaths?: string[];
  score?: number;
}

export interface HindsightClient {
  recall(params: {
    bank: string;
    query: string;
    tags: string[];
    tagsMatch: 'any_strict';
    limit: number;
    capabilityToken: string;
  }): Promise<HindsightRecallHit[]>;
}

export interface IsolatedProbeRunner {
  run(params: {
    command: string;
    args: string[];
    cwd: string;
    timeoutMs: number;
  }): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

export interface RepoToolsContext {
  repoRoot: string;
  hindsightBank: string;
  botTag: 'bot:haechi' | 'bot:bulgasari';
  hindsightCapabilityToken?: string;
  hindsightClient?: HindsightClient;
  isolatedProbeRunner?: IsolatedProbeRunner;
  allowedProbeCommands?: string[];
}

export interface RecallResultItem {
  content: string;
  tags: string[];
  validPaths: string[];
  stalePaths: string[];
}

const ALLOWED_GIT_SUBCOMMANDS = new Set([
  'log',
  'show',
  'blame',
  'diff',
  'merge-base',
  'cat-file',
  'rev-parse',
  'status',
]);

/**
 * Resolves a relative file path inside `repoRoot` and throws on symlink/traversal escape attempts.
 */
export async function resolveInsideRepo(repoRoot: string, relPath: string): Promise<string> {
  if (path.isAbsolute(relPath)) {
    throw new Error(`Path must be relative to repository root: "${relPath}"`);
  }
  const realRoot = await fs.realpath(repoRoot);
  const candidate = path.resolve(realRoot, relPath);
  if (candidate !== realRoot && !candidate.startsWith(`${realRoot}${path.sep}`)) {
    throw new Error(`Path traversal denied: "${relPath}"`);
  }
  try {
    const realCandidate = await fs.realpath(candidate);
    if (realCandidate !== realRoot && !realCandidate.startsWith(`${realRoot}${path.sep}`)) {
      throw new Error(`Symlink escape denied: "${relPath}"`);
    }
    return realCandidate;
  } catch (err) {
    // Allow non-existent path reporting back to caller only after lexical containment check.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return candidate;
    }
    throw err;
  }
}

export async function readRepoFile(
  repoRoot: string,
  relPath: string,
  startLine = 1,
  endLine = 250,
  maxBytes = DEFAULT_MAX_FILE_BYTES,
): Promise<{ path: string; startLine: number; endLine: number; content: string; truncated: boolean }> {
  const fullPath = await resolveInsideRepo(repoRoot, relPath);
  const raw = await fs.readFile(fullPath, 'utf8');
  const lines = raw.split('\n');
  const safeStart = Math.max(1, startLine);
  const safeEnd = Math.min(lines.length, Math.max(safeStart, endLine));
  let sliced = lines.slice(safeStart - 1, safeEnd).join('\n');
  let truncated = safeEnd < lines.length;

  if (Buffer.byteLength(sliced, 'utf8') > maxBytes) {
    sliced = Buffer.from(sliced, 'utf8').subarray(0, maxBytes).toString('utf8');
    truncated = true;
  }

  return {
    path: relPath,
    startLine: safeStart,
    endLine: safeEnd,
    content: sliced,
    truncated,
  };
}

export async function runRipgrepSearch(
  repoRoot: string,
  query: string,
  subpath?: string,
  maxMatches = 40,
): Promise<string> {
  const searchTarget = subpath ? await resolveInsideRepo(repoRoot, subpath) : await fs.realpath(repoRoot);
  const args = [
    '--no-heading',
    '--line-number',
    '--max-count',
    String(Math.min(Math.max(1, maxMatches), 100)),
    '--',
    query,
    searchTarget,
  ];
  try {
    const { stdout } = await execFileAsync('rg', args, {
      cwd: repoRoot,
      maxBuffer: DEFAULT_MAX_TOOL_OUTPUT_BYTES,
    });
    return stdout.trim() || '(no matches)';
  } catch (err) {
    const code = (err as { code?: number }).code;
    if (code === 1) {
      return '(no matches)';
    }
    throw err;
  }
}

export async function findSymbolReferences(
  repoRoot: string,
  symbol: string,
  maxMatches = 40,
): Promise<string> {
  if (!/^[A-Za-z_][A-Za-z0-9_.:-]*$/.test(symbol)) {
    throw new Error(`Invalid symbol identifier: "${symbol}"`);
  }
  const simpleName = symbol.split(/::|\./).pop() ?? symbol;
  try {
    const { stdout } = await execFileAsync(
      'rg',
      [
        '--no-heading',
        '--line-number',
        '--word-regexp',
        '--max-count',
        String(Math.min(Math.max(1, maxMatches), 100)),
        '--',
        simpleName,
        '.',
      ],
      { cwd: repoRoot, maxBuffer: DEFAULT_MAX_TOOL_OUTPUT_BYTES },
    );
    return stdout.trim() || '(no references found)';
  } catch (err) {
    const code = (err as { code?: number }).code;
    if (code === 1) {
      return '(no references found)';
    }
    throw err;
  }
}

export async function runGitInspect(
  repoRoot: string,
  subcommand: string,
  args: string[] = [],
): Promise<string> {
  if (!ALLOWED_GIT_SUBCOMMANDS.has(subcommand)) {
    throw new Error(
      `Disallowed git subcommand "${subcommand}". Allowed read-only commands: ${[...ALLOWED_GIT_SUBCOMMANDS].join(', ')}`,
    );
  }
  for (const arg of args) {
    if (arg.startsWith('--upload-pack') || arg.startsWith('--exec') || arg.includes('\0')) {
      throw new Error(`Unsafe git argument rejected: "${arg}"`);
    }
  }
  const { stdout } = await execFileAsync('git', [subcommand, ...args], {
    cwd: repoRoot,
    maxBuffer: DEFAULT_MAX_TOOL_OUTPUT_BYTES,
  });
  return stdout.trim();
}

async function checkHeadPathExists(repoRoot: string, filePath: string): Promise<boolean> {
  try {
    await execFileAsync('git', ['cat-file', '-e', `HEAD:${filePath}`], { cwd: repoRoot });
    return true;
  } catch {
    // Fall back to filesystem check if HEAD is not present (e.g., unit test temp dir without commits)
    try {
      const resolved = await resolveInsideRepo(repoRoot, filePath);
      await fs.access(resolved);
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Stateful bounded Hindsight recall wrapper enforcing `MAX_RECALLS_PER_LENS = 3`,
 * `tags_match: "any_strict"`, and HEAD staleness filtering on referenced paths.
 */
export function createBoundedHindsightRecall(ctx: RepoToolsContext) {
  let callCount = 0;

  return async (query: string, limit = 5): Promise<{ callsRemaining: number; items: RecallResultItem[] }> => {
    if (callCount >= MAX_RECALLS_PER_LENS) {
      throw new Error(
        `hindsight_recall call limit reached (${MAX_RECALLS_PER_LENS} calls max per lens).`,
      );
    }
    if (!ctx.hindsightClient || !ctx.hindsightCapabilityToken) {
      callCount += 1;
      return { callsRemaining: MAX_RECALLS_PER_LENS - callCount, items: [] };
    }

    callCount += 1;
    const rawHits = await ctx.hindsightClient.recall({
      bank: ctx.hindsightBank,
      query,
      tags: [ctx.botTag, 'bot:shared'],
      tagsMatch: 'any_strict',
      limit: Math.min(Math.max(1, limit), 10),
      capabilityToken: ctx.hindsightCapabilityToken,
    });

    const items: RecallResultItem[] = [];
    for (const hit of rawHits) {
      const validPaths: string[] = [];
      const stalePaths: string[] = [];
      for (const p of hit.referencedPaths ?? []) {
        if (await checkHeadPathExists(ctx.repoRoot, p)) {
          validPaths.push(p);
        } else {
          stalePaths.push(p);
        }
      }
      items.push({
        content: hit.content,
        tags: hit.tags ?? [],
        validPaths,
        stalePaths,
      });
    }

    return { callsRemaining: MAX_RECALLS_PER_LENS - callCount, items };
  };
}

const DEFAULT_ALLOWED_PROBES = new Set([
  'cargo',
  'pytest',
  'ruff',
  'go',
  'npm',
  'pnpm',
  'bun',
  'node',
  'ctest',
  'clang-format',
]);

export async function executeIsolatedProbe(
  ctx: RepoToolsContext,
  command: string,
  args: string[],
  timeoutMs = 60_000,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const allowed = new Set(ctx.allowedProbeCommands ?? DEFAULT_ALLOWED_PROBES);
  if (!allowed.has(command)) {
    throw new Error(`Probe command "${command}" is not in the isolated allowlist.`);
  }
  if (!ctx.isolatedProbeRunner) {
    throw new Error('No isolatedProbeRunner configured for this execution environment.');
  }
  return ctx.isolatedProbeRunner.run({
    command,
    args,
    cwd: ctx.repoRoot,
    timeoutMs: Math.min(Math.max(1000, timeoutMs), 180_000),
  });
}

/**
 * Builds the OpenAI Agents SDK dynamic lookup + verification toolset attached to review lenses.
 */
export function createRepoTools(ctx: RepoToolsContext) {
  const boundedRecall = createBoundedHindsightRecall(ctx);

  const readFilesTool = tool({
    name: 'read_files',
    description: 'Read a bounded line range of a repository file relative to repo root.',
    parameters: z.object({
      path: z.string().describe('Relative path within repository'),
      startLine: z.number().int().positive().default(1),
      endLine: z.number().int().positive().default(200),
    }),
    execute: async ({ path: relPath, startLine, endLine }) => {
      const res = await readRepoFile(ctx.repoRoot, relPath, startLine, endLine);
      return JSON.stringify(res);
    },
  });

  const rgSearchTool = tool({
    name: 'rg_search',
    description: 'Fast ripgrep text search inside the repository.',
    parameters: z.object({
      query: z.string().min(1),
      subpath: z.string().optional(),
      maxMatches: z.number().int().positive().max(100).default(40),
    }),
    execute: async ({ query, subpath, maxMatches }) =>
      runRipgrepSearch(ctx.repoRoot, query, subpath, maxMatches),
  });

  const symbolRefsTool = tool({
    name: 'symbol_refs',
    description: 'Locate callers and definitions matching a symbol identifier across the repo.',
    parameters: z.object({
      symbol: z.string().min(1),
      maxMatches: z.number().int().positive().max(100).default(40),
    }),
    execute: async ({ symbol, maxMatches }) =>
      findSymbolReferences(ctx.repoRoot, symbol, maxMatches),
  });

  const gitInspectTool = tool({
    name: 'git_inspect',
    description: 'Run read-only git inspection commands (log, show, blame, diff, merge-base, cat-file).',
    parameters: z.object({
      subcommand: z.enum(['log', 'show', 'blame', 'diff', 'merge-base', 'cat-file', 'rev-parse', 'status']),
      args: z.array(z.string()).default([]),
    }),
    execute: async ({ subcommand, args }) => runGitInspect(ctx.repoRoot, subcommand, args),
  });

  const hindsightRecallTool = tool({
    name: 'hindsight_recall',
    description: `Recall curated repo knowledge from Hindsight (max ${MAX_RECALLS_PER_LENS} calls per lens).`,
    parameters: z.object({
      query: z.string().min(2),
      limit: z.number().int().positive().max(10).default(5),
    }),
    execute: async ({ query, limit }) => JSON.stringify(await boundedRecall(query, limit)),
  });

  const runIsolatedProbeTool = tool({
    name: 'run_isolated_probe',
    description: 'Lazily execute an allowlisted offline build/test probe inside the --network none sandbox.',
    parameters: z.object({
      command: z.string().min(1),
      args: z.array(z.string()).default([]),
      timeoutMs: z.number().int().positive().max(180000).default(60000),
    }),
    execute: async ({ command, args, timeoutMs }) =>
      JSON.stringify(await executeIsolatedProbe(ctx, command, args, timeoutMs)),
  });

  return [
    readFilesTool,
    rgSearchTool,
    symbolRefsTool,
    gitInspectTool,
    hindsightRecallTool,
    runIsolatedProbeTool,
  ];
}
