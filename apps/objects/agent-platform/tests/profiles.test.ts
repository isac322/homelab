import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadAllRepoProfiles, loadRepoProfile } from '../src/config/profiles.js';

const PROFILES_DIR = path.resolve(process.cwd(), 'profiles');

describe('Repository Profiles', () => {
  it('loads and validates all 4 registered homelab repositories', async () => {
    const all = await loadAllRepoProfiles(PROFILES_DIR);
    expect([...all.keys()].sort()).toEqual([
      'isac322/cc-lb',
      'isac322/krema',
      'isac322/kwin-mcp',
      'isac322/pillar-csi',
    ]);

    for (const profile of all.values()) {
      expect(profile.projectOwner).toBe('isac322');
      expect(profile.defaultBranch).toBe('main');
      expect(profile.reviewInvariants.length).toBeGreaterThan(0);
    }

    const ccLb = await loadRepoProfile('isac322/cc-lb', PROFILES_DIR);
    expect(ccLb.reviewInvariants.some((inv) => inv.includes('SQLx'))).toBe(true);
  });
});
