import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  defaultHindsightBankForRepo,
  loadAllRepoProfiles,
  loadRepoProfile,
} from '../src/config/profiles.js';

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

    for (const [slug, profile] of all) {
      expect(profile.projectOwner).toBe('isac322');
      expect(profile.hindsightBank).toBe(defaultHindsightBankForRepo(slug));
      expect(profile.reviewInvariants.length).toBeGreaterThan(0);
      expect(profile.testCommands.length).toBeGreaterThan(0);
    }
  });

  it('includes sqlx in isac322/cc-lb highRiskDependencies and QML paths in krema', async () => {
    const ccLb = await loadRepoProfile('isac322/cc-lb', PROFILES_DIR);
    expect(ccLb.highRiskDependencies).toContain('sqlx');
    expect(ccLb.visualPaths.length).toBeGreaterThan(0);

    const krema = await loadRepoProfile('isac322/krema', PROFILES_DIR);
    expect(krema.visualPaths).toContain('src/qml/**');

    const pillar = await loadRepoProfile('isac322/pillar-csi', PROFILES_DIR);
    expect(pillar.visualPaths).toEqual([]);
  });
});
