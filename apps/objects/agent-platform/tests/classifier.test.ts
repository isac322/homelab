import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadRepoProfile } from '../src/config/profiles.js';
import {
  classifyDependabotPr,
  classifyPrChangeKind,
  isCleanMergeOrRebaseCarryover,
} from '../src/context-pack/classifier.js';

const PROFILES_DIR = path.resolve(process.cwd(), 'profiles');

describe('Preflight Classifiers', () => {
  it('escalates cc-lb sqlx Dependabot bumps to D2 core_review with isolated probe', async () => {
    const ccLb = await loadRepoProfile('isac322/cc-lb', PROFILES_DIR);
    const result = classifyDependabotPr(
      {
        isDependabot: true,
        changedFiles: ['Cargo.toml', 'Cargo.lock'],
        hasCodeChanges: false,
        updates: [{ name: 'sqlx', fromVersion: '0.8.2', toVersion: '0.8.6', updateType: 'minor' }],
      },
      ccLb,
    );
    expect(result.tier).toBe('D2');
    expect(result.modelScope).toBe('dependabot_d2');
    expect(result.requireIsolatedProbe).toBe(true);
    expect(result.autoApproveEligible).toBe(false);
  });

  it('classifies lockfile-only safe patch bump as D0 auto-approve', async () => {
    const ccLb = await loadRepoProfile('isac322/cc-lb', PROFILES_DIR);
    const result = classifyDependabotPr(
      {
        isDependabot: true,
        changedFiles: ['Cargo.lock'],
        hasCodeChanges: false,
        updates: [{ name: 'itoa', fromVersion: '1.0.10', toVersion: '1.0.11', updateType: 'patch' }],
      },
      ccLb,
    );
    expect(result.tier).toBe('D0');
    expect(result.modelScope).toBeNull();
    expect(result.autoApproveEligible).toBe(true);
  });

  it('routes non-high-risk minor manifest updates to D1 lightweight scope', async () => {
    const ccLb = await loadRepoProfile('isac322/cc-lb', PROFILES_DIR);
    const result = classifyDependabotPr(
      {
        isDependabot: true,
        changedFiles: ['Cargo.toml', 'Cargo.lock'],
        hasCodeChanges: false,
        updates: [{ name: 'uuid', fromVersion: '1.10.0', toVersion: '1.11.0', updateType: 'minor' }],
      },
      ccLb,
    );
    expect(result.tier).toBe('D1');
    expect(result.modelScope).toBe('dependabot_d1');
    expect(result.requireIsolatedProbe).toBe(false);
  });

  it('detects clean merge/rebase carryover using unordered patch-id set equality', () => {
    expect(isCleanMergeOrRebaseCarryover(['pid-a', 'pid-b'], ['pid-b', 'pid-a'])).toBe(true);
    expect(isCleanMergeOrRebaseCarryover(['pid-a', 'pid-b'], ['pid-a', 'pid-c'])).toBe(false);
    expect(isCleanMergeOrRebaseCarryover([], [])).toBe(false);
  });

  it('distinguishes docs_prose vs code vs mixed PRs', () => {
    expect(classifyPrChangeKind(['README.md', 'docs/architecture.mdx'])).toBe('docs_prose');
    expect(classifyPrChangeKind(['src/main.rs'])).toBe('code');
    expect(classifyPrChangeKind(['README.md', 'src/main.rs'])).toBe('mixed');
  });
});
