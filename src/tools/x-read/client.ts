/**
 * Client of the xAI Responses API for the hosted x_search tool, used by x_read and x_search.
 * Plain fetch with a 60 s timeout unless the call sets another, and a 4 MiB cap on the reply. The key comes from
 * OMC_X_API_KEY or XAI_API_KEY, the model from OMC_X_MODEL and the base URL from OMC_X_BASE_URL. Ported from oh-my-pi crates/web/src/sites/twitter.rs
 * (MIT): the request body (`open`) and the choice of the final answer (`answer`).
 */

import { isExternalLLMDisabled } from '../../lib/security-config.js';
import { redactTokens } from '../../notifications/redact.js';
import { validateServiceUrl } from '../../utils/ssrf-guard.js';

export const DEFAULT_X_MODEL = 'grok-4.5';
export const DEFAULT_X_BASE_URL = 'https://api.x.ai/v1';

const TIMEOUT_MS = 60_000;
const REPLY_MAX_BYTES = 4 * 1024 * 1024;
const ERROR_EXCERPT_CHARS = 300;
// Phases of a message that the model sets. Other messages have no phase.
const PHASES = new Set(['commentary', 'final_answer']);
// A message with at least this many UTF-16 units of text is kept without a phase, as the source does.
const LONG_MESSAGE_UNITS = 300;

export interface XSearchCall {
  input: unknown;
  tools: unknown[];
  model: string;
  /** Milliseconds before the call gives up. Defaults to 60 s. */
  timeoutMs?: number;
}

/** The model that x_read and x_search use: OMC_X_MODEL, or the default. */
export function xModel(): string {
  return process.env.OMC_X_MODEL?.trim() || DEFAULT_X_MODEL;
}

/** One POST to `<base>/responses` with the hosted x_search tool. Resolves to the parsed reply. */
export async function callXSearch(call: XSearchCall): Promise<unknown> {
  if (isExternalLLMDisabled()) {
    throw new Error('External LLM calls are disabled by the security policy (disableExternalLLM)');
  }
  const apiKey = process.env.OMC_X_API_KEY?.trim() || process.env.XAI_API_KEY?.trim();
  if (!apiKey) throw new Error('OMC_X_API_KEY is not set: set it, or XAI_API_KEY, to an xAI API key');
  const baseUrl = (process.env.OMC_X_BASE_URL?.trim() || DEFAULT_X_BASE_URL).replace(/\/+$/, '');
  const check = validateServiceUrl(baseUrl, { allowLoopbackHttp: true });
  if (!check.allowed) throw new Error(`OMC_X_BASE_URL ${check.reason}`);

  const timeoutMs = call.timeoutMs ?? TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${baseUrl}/responses`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: call.model,
        input: call.input,
        tools: call.tools,
        max_turns: 2,
        reasoning: { effort: 'low' },
      }),
      // A redirect would resend the key and the prompt to a place the URL check above never saw.
      redirect: 'error',
      signal: controller.signal,
    });
    const text = await readBounded(response);
    if (!response.ok) {
      const excerpt = redactKey(text, apiKey).slice(0, ERROR_EXCERPT_CHARS);
      throw new Error(`xAI returned HTTP ${response.status}: ${excerpt}`);
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error('xAI returned a reply that is not JSON');
    }
  } catch (error) {
    if (controller.signal.aborted) throw new Error(`xAI did not answer within ${timeoutMs / 1000} s`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** The post and profile counts that the hosted tool reports for the reply. */
export function fetchedCounts(reply: unknown): { posts: number; profiles: number } {
  const details = isRecord(reply) && isRecord(reply.usage) ? reply.usage.server_side_tool_usage_details : undefined;
  const count = (key: string): number => {
    const value = isRecord(details) ? details[key] : undefined;
    return typeof value === 'number' ? value : 0;
  };
  return { posts: count('x_posts_fetched'), profiles: count('x_users_fetched') };
}

/**
 * The text of the answer the model gives to the user. When some messages have a phase, only the final_answer ones are
 * kept (the rest is the hosted tool's relay). Without phases, the last message, the messages with a citation and the
 * long ones are kept. Undefined when nothing is left.
 */
export function answer(reply: unknown): string | undefined {
  const messages = arr(reply, 'output').filter((item) => {
    if (!isRecord(item)) return false;
    if (item.type !== undefined && item.type !== null) return item.type === 'message';
    return Array.isArray(item.content);
  });
  if (messages.length === 0) {
    return isRecord(reply) && typeof reply.output_text === 'string' ? reply.output_text : undefined;
  }

  const last = messages[messages.length - 1];
  const phased = messages.some((item) => phase(item) === 'final_answer');
  if (!phased && phase(last) !== 'commentary' && texts(last).length === 0) return undefined;

  const kept: string[] = [];
  for (const item of messages) {
    const itemPhase = phase(item);
    const keep = phased
      ? itemPhase === 'final_answer'
      : itemPhase === undefined &&
        (item === last || cited(item) || texts(item).reduce((units, text) => units + text.length, 0) >= LONG_MESSAGE_UNITS);
    if (keep) kept.push(...texts(item));
  }
  return kept.length > 0 ? kept.join('\n') : undefined;
}

/** The trimmed, non-empty texts of a message's content parts. */
function texts(message: unknown): string[] {
  return arr(message, 'content').flatMap((part) => {
    if (!isRecord(part)) return [];
    const value = part.output_text ?? part.text;
    if (typeof value !== 'string') return [];
    const trimmed = value.trim();
    return trimmed === '' ? [] : [trimmed];
  });
}

function phase(message: unknown): string | undefined {
  const value = isRecord(message) ? message.phase : undefined;
  return typeof value === 'string' && PHASES.has(value) ? value : undefined;
}

function cited(message: unknown): boolean {
  const hasCitation = (value: unknown): boolean =>
    arr(value, 'annotations').some(
      (annotation) =>
        isRecord(annotation) && annotation.type === 'url_citation' && typeof annotation.url === 'string',
    );
  return hasCitation(message) || arr(message, 'content').some(hasCitation);
}

/** Masks the literal key in `text`, and the secret shapes too, so an echoed key does not reach the model. */
function redactKey(text: string, apiKey: string): string {
  return redactTokens(text, { keyShapes: true }).split(apiKey).join('****');
}

/** The body as text, refused (and cut off) as soon as it passes REPLY_MAX_BYTES. */
async function readBounded(response: Response): Promise<string> {
  if (Number(response.headers.get('content-length') ?? 0) > REPLY_MAX_BYTES) throw replyTooLarge();
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > REPLY_MAX_BYTES) {
      await reader.cancel();
      throw replyTooLarge();
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

function replyTooLarge(): Error {
  return new Error('xAI reply is larger than 4 MiB');
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function arr(value: unknown, key: string): unknown[] {
  const found = isRecord(value) ? value[key] : undefined;
  return Array.isArray(found) ? found : [];
}
