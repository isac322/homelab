import { describe, expect, it } from 'vitest';
import { resolveModelPolicy } from '../src/config/models.js';

describe('Model Policy', () => {
  it('routes core review and bulgasari coding tasks to gpt-6.2-sol high', () => {
    for (const scope of ['core_review', 'bulgasari'] as const) {
      const policy = resolveModelPolicy(scope);
      expect(policy.model).toBe('gpt-6.2-sol');
      expect(policy.reasoningEffort).toBe('high');
      expect(policy.tier).toBe('core');
    }
  });

  it('routes post_retain async memory extraction to gpt-6-luna low matching Hindsight config', () => {
    const policy = resolveModelPolicy('post_retain');
    expect(policy.model).toBe('gpt-6-luna');
    expect(policy.reasoningEffort).toBe('low');
    expect(policy.tier).toBe('memory');
  });
});
