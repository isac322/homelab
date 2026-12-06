import OpenAI from 'openai';
import { OpenAIProvider } from '@openai/agents';
import type { ModelSettings } from '@openai/agents';
import { type ModelScope, resolveModelPolicy } from '../config/models.js';

export const DEFAULT_MODEL_PROXY_BASE_URL = 'http://127.0.0.1:8317/v1';
export const DEFAULT_MODEL_PROXY_USER_AGENT = 'OpenAI/JS 7.45.1';

export interface ModelProviderConfig {
  baseURL?: string;
  apiKey?: string;
  userAgent?: string;
  useResponses?: boolean;
}

/**
 * Creates an OpenAIProvider pre-configured for the colocated `model-proxy` sidecar,
 * injecting the required `OpenAI/JS 7.45.1` User-Agent header verified against Cloudflare.
 */
export function createModelProxyProvider(config: ModelProviderConfig = {}): OpenAIProvider {
  const baseURL = config.baseURL ?? process.env.MODEL_PROXY_BASE_URL ?? DEFAULT_MODEL_PROXY_BASE_URL;
  const apiKey = config.apiKey ?? process.env.MODEL_PROXY_API_KEY ?? 'proxy-managed';
  const userAgent = config.userAgent ?? DEFAULT_MODEL_PROXY_USER_AGENT;

  const client = new OpenAI({
    baseURL,
    apiKey,
    defaultHeaders: {
      'User-Agent': userAgent,
    },
  });

  return new OpenAIProvider({
    openAIClient: client,
    useResponses: config.useResponses ?? true,
  });
}

export function buildModelSettingsForScope(scope: ModelScope): {
  model: 'gpt-6.2-sol' | 'gpt-6-luna';
  modelSettings: ModelSettings;
} {
  const policy = resolveModelPolicy(scope);
  return {
    model: policy.model,
    modelSettings: {
      reasoning: {
        effort: policy.reasoningEffort,
      },
    },
  };
}
