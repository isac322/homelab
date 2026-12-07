import { z } from 'zod';

/**
 * Simplified model routing for native Codex CLI execution + async Hindsight memory extraction.
 */
export const ModelScopeSchema = z.enum(['core_review', 'bulgasari', 'post_retain']);

export type ModelScope = z.infer<typeof ModelScopeSchema>;

export const ReasoningEffortSchema = z.enum(['low', 'medium', 'high']);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export interface ModelPolicy {
  readonly scope: ModelScope;
  readonly model: 'gpt-6.2-sol' | 'gpt-6-luna';
  readonly reasoningEffort: ReasoningEffort;
  readonly tier: 'core' | 'memory';
}

const MODEL_POLICY_TABLE: Record<ModelScope, ModelPolicy> = {
  core_review: {
    scope: 'core_review',
    model: 'gpt-6.2-sol',
    reasoningEffort: 'high',
    tier: 'core',
  },
  bulgasari: {
    scope: 'bulgasari',
    model: 'gpt-6.2-sol',
    reasoningEffort: 'high',
    tier: 'core',
  },
  post_retain: {
    scope: 'post_retain',
    model: 'gpt-6-luna',
    reasoningEffort: 'low',
    tier: 'memory',
  },
};

export function resolveModelPolicy(scope: ModelScope): ModelPolicy {
  return MODEL_POLICY_TABLE[scope];
}
