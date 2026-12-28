import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  loadAllRepoProfiles,
  loadRepoProfile,
  resolveBulgasariRepoProfile,
} from '../src/config/profiles.js';

const PROFILES_DIR = path.resolve(process.cwd(), 'profiles');

describe('Repository Profiles', () => {
  it('loads all registered repository profiles with visualPaths defaults', async () => {
    const all = await loadAllRepoProfiles(PROFILES_DIR);
    expect([...all.keys()].sort()).toEqual([
      'isac322/agent-kwin',
      'isac322/cc-lb',
      'isac322/cc-lb-plugin-subscription-launderer',
      'isac322/flareway',
      'isac322/herdr-keep',
      'isac322/herdr-veil',
      'isac322/krema',
      'isac322/pillar-csi',
      'isac322/rkmon',
      'isac322/sorime',
      'isac322/subsync-studio',
      'isac322/versitygw-cosi-driver',
    ]);

    for (const profile of all.values()) {
      expect(profile.projectOwner).toBe('isac322');
      expect(Array.isArray(profile.visualPaths)).toBe(true);
    }

    const ccLb = await loadRepoProfile('isac322/cc-lb', PROFILES_DIR);
    expect(ccLb).toEqual({
      repo: 'isac322/cc-lb',
      projectOwner: 'isac322',
      visualPaths: [
        'crates/cc-lb-admin/web/index.html',
        'crates/cc-lb-admin/web/public/**',
        'crates/cc-lb-admin/web/src/**',
      ],
    });

    const fallback = resolveBulgasariRepoProfile('isac322/unlisted-repo', all);
    expect(fallback).toEqual({
      repo: 'isac322/unlisted-repo',
      projectOwner: 'isac322',
      visualPaths: [],
    });
  });
});
