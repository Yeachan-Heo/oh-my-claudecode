/**
 * Settings of the semantic index, read from the OMC_SEMANTIC_* environment. The index is off unless OMC_SEMANTIC_INDEX is
 * 1. A plain-http base URL is accepted only for the literal loopback addresses (the rule of the Jev endpoint), so code
 * never travels in clear text to a remote host. The API key comes from OMC_SEMANTIC_API_KEY only.
 */

import { isLoopbackJevEndpoint } from '../../../scripts/lib/jev-endpoint.mjs';
import { parseDisabledGroups } from '../../../scripts/lib/tool-groups.mjs';

export type SemanticProvider = 'ollama' | 'openai-compatible';

export interface SemanticConfig {
  provider: SemanticProvider;
  /** The server root, without a trailing slash. The embedding route is added by the embedder. */
  baseUrl: string;
  model: string;
  apiKey: string | undefined;
}

const OLLAMA_DEFAULT_BASE_URL = 'http://127.0.0.1:11434';

export function semanticIndexEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_SEMANTIC_INDEX === '1' && !parseDisabledGroups(env.OMC_DISABLE_TOOLS ?? '').has('semantic');
}

export function readSemanticConfig(env: NodeJS.ProcessEnv = process.env): SemanticConfig {
  const provider = env.OMC_SEMANTIC_PROVIDER?.trim() || 'ollama';
  if (provider !== 'ollama' && provider !== 'openai-compatible') {
    throw new Error('OMC_SEMANTIC_PROVIDER must be ollama or openai-compatible.');
  }
  const model = env.OMC_SEMANTIC_MODEL?.trim();
  if (!model) throw new Error('OMC_SEMANTIC_MODEL is required: the name of the embedding model.');
  const configured = env.OMC_SEMANTIC_BASE_URL?.trim();
  if (!configured && provider === 'openai-compatible') {
    throw new Error('OMC_SEMANTIC_BASE_URL is required for openai-compatible.');
  }
  return {
    provider,
    baseUrl: checkBaseUrl(configured || OLLAMA_DEFAULT_BASE_URL),
    model,
    apiKey: env.OMC_SEMANTIC_API_KEY || undefined,
  };
}

function checkBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('OMC_SEMANTIC_BASE_URL is not a URL.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('OMC_SEMANTIC_BASE_URL must be an http or https URL.');
  }
  if (url.username !== '' || url.password !== '') {
    throw new Error('OMC_SEMANTIC_BASE_URL must not contain a username or a password: put the key in OMC_SEMANTIC_API_KEY.');
  }
  if (url.search !== '' || url.hash !== '') {
    throw new Error('OMC_SEMANTIC_BASE_URL must not contain a query or a fragment.');
  }
  if (url.protocol === 'http:' && !isLoopbackJevEndpoint(value)) {
    throw new Error(
      'OMC_SEMANTIC_BASE_URL: http only for loopback (127.0.0.1 or [::1]); use https for a remote host.',
    );
  }
  return value.replace(/\/+$/, '');
}
