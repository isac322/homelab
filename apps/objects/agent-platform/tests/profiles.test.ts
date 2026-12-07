import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadAllRepoProfiles, loadRepoProfile } from '../src/config/profiles.js';

const PROFILES_DIR = path.resolve(process.cwd(), 'profiles');

describe('Repository Profiles', () => {
  it('loads minimal { repo, projectOwner } profiles without reviewInvariants or defaultBranch', async () => {
    const all = await loadAllRepoProfiles(PROFILES_DIR);
    expect([...all.keys()].sort()).toEqual([
      'isac322/cc-lb',
      'isac322/krema',
      'isac322/kwin-mcp',
      'isac322/pillar-csi',
    ]);

    for (const profile of all.values()) {
      expect(profile.projectOwner).toBe('isac322');
      expect(Object.keys(profile).sort()).toEqual(['projectOwner', 'repo']);
    }

    const ccLb = await loadRepoProfile('isac322/cc-lb', PROFILES_DIR);
    expect(ccLb).toEqual({ repo: 'isac322/cc-lb', projectOwner: 'isac322' });
  });
});
