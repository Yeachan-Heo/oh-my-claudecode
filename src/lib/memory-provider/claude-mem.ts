/**
 * The claude-mem dialect of the external memory provider: one GET of the context endpoint per call, for the recall hook
 * (scope agent, with the prompt as the query) and for session start (scope session-start). The answer is a text of at
 * most 6 KB, returned as the untrusted envelope. One request, no retries, no redirects, a 1 MiB answer cap, and a timeout.
 * The token goes only in the Authorization header; a missing token sends nothing.
 *
 * Source of the request shape and of the empty answer rule: claude-mem (Apache-2.0), cowork/PRO-ENDPOINT-SPEC.md, section 2
 * (GET /api/hooks/context, `{"context": ""}` for no memory).
 */

import type { MemoryEgress } from '../../../scripts/lib/memory-egress.mjs';
import type { ClaudeMemConfig } from './config.js';
import { EXTERNAL_NOTICE, MAX_RESPONSE_BYTES } from './provider.js';

/** The context text of one answer, in bytes. */
export const CONTEXT_BYTES = 6 * 1024;
/** The query of the recall scope, in code points. */
const QUERY_CODE_POINTS = 500;

export type ClaudeMemScope = 'session-start' | 'agent';

function cutBytes(text: string, maxBytes: number): string {
  let out = '';
  let bytes = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8');
    if (bytes + size > maxBytes) break;
    out += char;
    bytes += size;
  }
  return out;
}

/**
 * The context text of the service for one scope, at most CONTEXT_BYTES, or null when the service is not reached, answers
 * with an error, has no memory for the scope, or `egress` refuses the request. The request is refused under disableExternalLLM
 * at every address, a literal loopback one included.
 */
export async function claudeMemContext(
  config: ClaudeMemConfig,
  env: NodeJS.ProcessEnv,
  input: { scope: ClaudeMemScope; query?: string },
  egress: MemoryEgress,
): Promise<string | null> {
  const token = (env[config.tokenEnv] ?? '').trim();
  if (token === '') return null;
  const url = new URL('/api/hooks/context', config.baseUrl);
  url.searchParams.set('project', config.project);
  url.searchParams.set('scope', input.scope);
  if (input.scope === 'agent') {
    url.searchParams.set('q', Array.from(input.query ?? '').slice(0, QUERY_CODE_POINTS).join(''));
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  try {
    const response = await egress.fetch(url.href, {
      method: 'GET',
      headers: { accept: 'application/json', authorization: `Bearer ${token}`, 'x-cmem-platform': 'claude' },
      redirect: 'error',
      signal: controller.signal,
    }, 'refuse');
    if (!response.ok) return null;
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) return null;
    const parsed = JSON.parse(text) as { context?: unknown };
    if (typeof parsed.context !== 'string' || parsed.context.trim() === '') return null;
    return cutBytes(parsed.context.trim(), CONTEXT_BYTES);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** The untrusted envelope of a claude-mem context, as one JSON line; `<` is written as \u003c so it cannot close a frame. */
export function claudeMemEnvelope(context: string): string {
  return JSON.stringify({ untrusted_external_context: { notice: EXTERNAL_NOTICE, context } }).replace(/</g, '\\u003c');
}
