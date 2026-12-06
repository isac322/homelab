import { z } from 'zod';

/**
 * Approved execution scopes for D1 model routing.
 * Lightweight review scopes MUST use `gpt-6.2-sol` (low/medium) — never `gpt-6.2-astra`.
 * Post-retain async memory summarization uses `gpt-6-luna` matching Hindsight's production config.
 */
export const ModelScopeSchema = z.enum([
  'core_review',
  'dependabot_d2',
  'bulgasari',
  'dependabot_d1',
  'docs_convention_p3',
  'r2_docs_prose',
  'post_retain',
]);

export type ModelScope = z.infer<typeof ModelScopeSchema>;

export const ReasoningEffortSchema = z.enum(['low', 'medium', 'high']);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export interface ModelPolicy {
  readonly scope: ModelScope;
  readonly model: 'gpt-6.2-sol' | 'gpt-6-luna';
  readonly reasoningEffort: ReasoningEffort;
  readonly tier: 'core' | 'lightweight' | 'memory';
}

export const LIGHTWEIGHT_SCOPES: ReadonlySet<ModelScope> = new Set([
  'dependabot_d1',
  'docs_convention_p3',
  'r2_docs_prose',
]);

const MODEL_POLICY_TABLE: Record<ModelScope, ModelPolicy> = {
  core_review: {
    scope: 'core_review',
    model: 'gpt-6.2-sol',
    reasoningEffort: 'high',
    tier: 'core',
  },
  dependabot_d2: {
    scope: 'dependabot_d2',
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
  dependabot_d1: {
    scope: 'dependabot_d1',
    model: 'gpt-6.2-sol',
    reasoningEffort: 'low',
    tier: 'lightweight',
  },
  docs_convention_p3: {
    scope: 'docs_convention_p3',
    model: 'gpt-6.2-sol',
    reasoningEffort: 'low',
    tier: 'lightweight',
  },
  r2_docs_prose: {
    scope: 'r2_docs_prose',
    model: 'gpt-6.2-sol',
    reasoningEffort: 'medium',
    tier: 'lightweight',
  },
  post_retain: {
    scope: 'post_retain',
    model: 'gpt-6-luna',
    reasoningEffort: 'low',
    tier: 'memory',
  },
};

export function resolveModelPolicy(scope: ModelScope): ModelPolicy {
  const policy = MODEL_POLICY_TABLE[scope];
  assertNoAstraInLightweight(scope, policy.model);
  return policy;
}

/**
 * Runtime guardrail ensuring expensive `astra` flagship models are never routed into lightweight scopes.
 */
export function assertNoAstraInLightweight(scope: ModelScope, modelName: string): void {
  if (LIGHTWEIGHT_SCOPES.has(scope) && modelName.toLowerCase().includes('astra')) {
    throw new Error(
      `Forbidden model "${modelName}" for lightweight scope "${scope}": use gpt-6.2-sol (low/medium).`,
    );
  }
}
