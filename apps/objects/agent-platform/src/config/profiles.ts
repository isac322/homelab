import fs from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';

export const RepoProfileSchema = z.object({
  repo: z.string().regex(/^[^/\s]+\/[^/\s]+$/, 'Expected owner/repo slug'),
  projectOwner: z.string().min(1),
  visualPaths: z.array(z.string().min(1)).default([]),
});

export type RepoProfile = z.infer<typeof RepoProfileSchema>;

export async function loadRepoProfile(repoSlug: string, profilesDir: string): Promise<RepoProfile> {
  const profiles = await loadAllRepoProfiles(profilesDir);
  const match = profiles.get(repoSlug);
  if (!match) {
    throw new Error(`No repository profile registered for "${repoSlug}" in ${profilesDir}`);
  }
  return match;
}

/**
 * Resolves a repository profile for `bulgasaribot`, falling back to installation
 * defaults (`projectOwner = owner`, `visualPaths = []`) for any repository delivered
 * by the GitHub App even if no explicit YAML file is checked in.
 */
export function resolveBulgasariRepoProfile(
  repoSlug: string,
  profiles: ReadonlyMap<string, RepoProfile>,
): RepoProfile {
  const match = profiles.get(repoSlug);
  if (match) {
    return match;
  }
  const owner = repoSlug.split('/', 1)[0];
  if (!owner || !repoSlug.includes('/')) {
    throw new Error(`Invalid repository slug "${repoSlug}"`);
  }
  return {
    repo: repoSlug,
    projectOwner: owner,
    visualPaths: [],
  };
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
