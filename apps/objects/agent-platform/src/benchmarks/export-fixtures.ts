import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface ExportPrFixtureOptions {
  repo: string;
  prNumber: number;
  outDir: string;
}

/**
 * Exports a real GitHub PR via `gh` CLI into a normalized Phase 0 replay fixture + diff file.
 */
export async function exportPrFixture(options: ExportPrFixtureOptions): Promise<string> {
  const { stdout: prJsonRaw } = await execFileAsync('gh', [
    'pr',
    'view',
    String(options.prNumber),
    '--repo',
    options.repo,
    '--json',
    'number,title,author,baseRefOid,headRefOid,files',
  ]);
  const pr = JSON.parse(prJsonRaw) as {
    number: number;
    title: string;
    author: { login: string; is_bot?: boolean };
    baseRefOid: string;
    headRefOid: string;
    files: Array<{ path: string }>;
  };

  const { stdout: diffRaw } = await execFileAsync('gh', [
    'pr',
    'diff',
    String(options.prNumber),
    '--repo',
    options.repo,
  ]);

  const slug = `${options.repo.replace('/', '__')}-pr-${pr.number}`;
  const diffFileName = `${slug}.diff`;
  await fs.mkdir(options.outDir, { recursive: true });
  await fs.writeFile(path.join(options.outDir, diffFileName), diffRaw, 'utf8');

  const isDependabot = pr.author.login.toLowerCase().includes('dependabot');
  const isBotAuthor = isDependabot || pr.author.login.toLowerCase().includes('bot');

  const fixture = {
    id: slug,
    repo: options.repo,
    prNumber: pr.number,
    round: 1,
    baseSha: pr.baseRefOid,
    headSha: pr.headRefOid,
    isBotAuthor,
    isDependabot,
    changedFiles: pr.files.map((f) => f.path),
    diffFile: diffFileName,
    candidateFindings: [],
    expected: {
      event: 'COMMENT',
      escalateToOwner: false,
      p0p1Ids: [],
      p2Ids: [],
      falsePositiveIds: [],
    },
  };

  const outJsonPath = path.join(options.outDir, `${slug}.json`);
  await fs.writeFile(outJsonPath, JSON.stringify(fixture, null, 2), 'utf8');
  return outJsonPath;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let repo = '';
  let prNumber = 0;
  let outDir = 'fixtures/exported';

  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--repo' && args[i + 1]) {
      repo = args[++i]!;
    } else if (args[i] === '--pr' && args[i + 1]) {
      prNumber = Number.parseInt(args[++i]!, 10);
    } else if (args[i] === '--out' && args[i + 1]) {
      outDir = args[++i]!;
    }
  }

  if (!repo || !prNumber) {
    console.error('Usage: tsx src/benchmarks/export-fixtures.ts --repo <owner/repo> --pr <number> [--out <dir>]');
    process.exitCode = 1;
    return;
  }

  const outPath = await exportPrFixture({
    repo,
    prNumber,
    outDir: path.resolve(process.cwd(), outDir),
  });
  console.log(`Exported fixture to ${outPath}`);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
