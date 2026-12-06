import fs from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';

export const RepoProfileSchema = z.object({
  repo: z.string().regex(/^[^/\s]+\/[^/\s]+$/, 'Expected owner/repo slug'),
  projectOwner: z.string().min(1),
  defaultBranch: z.string().min(1).default('main'),
  language: z.string().min(1),
  visualPaths: z.array(z.string()).default([]),
  testCommands: z.array(z.string()).min(1),
  lintCommands: z.array(z.string()).default([]),
  highRiskDependencies: z.array(z.string()).default([]),
  reviewInvariants: z.array(z.string()).min(1),
  hindsightBank: z.string().regex(/^repo--[a-z0-9-]+--[a-z0-9-]+$/i, 'Expected repo--<owner>--<repo>'),
});

export type RepoProfile = z.infer<typeof RepoProfileSchema>;

export function defaultHindsightBankForRepo(repoSlug: string): string {
  const [owner, name] = repoSlug.split('/');
  return `repo--${owner}--${name}`;
}

export async function loadRepoProfile(repoSlug: string, profilesDir: string): Promise<RepoProfile> {
  const profiles = await loadAllRepoProfiles(profilesDir);
  const match = profiles.get(repoSlug);
  if (!match) {
    throw new Error(`No repository profile registered for "${repoSlug}" in ${profilesDir}`);
  }
  return match;
}

export async function loadAllRepoProfiles(profilesDir: string): Promise<Map<string, RepoProfile>> {
  const entries = await fs.readdir(profilesDir, { withFileTypes: true });
  const result = new Map<string, RepoProfile>();

  for (const entry of entries) {
    if (!entry.isFile() || (!entry.name.endsWith('.yaml') && !entry.name.endsWith('.yml'))) {
      continue;
    }
    const fullPath = path.join(profilesDir, entry.name);
    const raw = await fs.readFile(fullPath, 'utf8');
    const parsed = RepoProfileSchema.parse(YAML.parse(raw));
    result.set(parsed.repo, parsed);
  }

  return result;
}
