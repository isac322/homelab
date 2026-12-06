import { describe, expect, it } from 'vitest';
import {
  assertNoAstraInLightweight,
  LIGHTWEIGHT_SCOPES,
  resolveModelPolicy,
} from '../src/config/models.js';

describe('D1 Model Policy', () => {
  it('routes core review, Dependabot D2, and bulgasari scopes to gpt-6.2-sol high', () => {
    for (const scope of ['core_review', 'dependabot_d2', 'bulgasari'] as const) {
      const policy = resolveModelPolicy(scope);
      expect(policy.model).toBe('gpt-6.2-sol');
      expect(policy.reasoningEffort).toBe('high');
      expect(policy.tier).toBe('core');
    }
  });

  it('routes the 3 lightweight scopes strictly to gpt-6.2-sol low/medium (never astra)', () => {
    const d1 = resolveModelPolicy('dependabot_d1');
    expect(d1.model).toBe('gpt-6.2-sol');
    expect(d1.reasoningEffort).toBe('low');

    const docs = resolveModelPolicy('docs_convention_p3');
    expect(docs.model).toBe('gpt-6.2-sol');
    expect(docs.reasoningEffort).toBe('low');

    const r2Docs = resolveModelPolicy('r2_docs_prose');
    expect(r2Docs.model).toBe('gpt-6.2-sol');
    expect(r2Docs.reasoningEffort).toBe('medium');

    for (const scope of LIGHTWEIGHT_SCOPES) {
      expect(() => assertNoAstraInLightweight(scope, 'gpt-6.2-astra')).toThrow(/Forbidden model/);
    }
  });

  it('routes post_retain async memory extraction to gpt-6-luna matching Hindsight config', () => {
    const policy = resolveModelPolicy('post_retain');
    expect(policy.model).toBe('gpt-6-luna');
    expect(policy.reasoningEffort).toBe('low');
    expect(policy.tier).toBe('memory');
  });
});
