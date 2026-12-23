/* global process, fetch, AbortController, URL, setTimeout, clearTimeout */
/**
 * Chat client for OpenAI-compatible endpoints: one POST to <baseUrl>/chat/completions, classified failures, holds after a
 * 429 or a 401, and rotation to the next key or profile only after a 429 or a 401 (a transport error or a 5xx is not sent on).
 *
 * Kinds of failure (ProviderCallError.kind): retriable (network error, timeout, 5xx, a redirect that is refused), fatal (other
 * 4xx, an answer without message content), exhausted (every profile held or rejected; retryAt is the earliest release).
 * The rules of the holds and the rotation follow claude-mem's OpenAI-compatible profile design (Apache-2.0,
 * docs/architecture/openai-compat-profiles.md, docs/public/usage/gemini-provider.mdx, openrouter-provider.mdx).
 */
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { keysFor } from './endpoint-profiles.mjs';

const require = createRequire(import.meta.url);
const { mask } = require('../provider/lib/redact.cjs');

const DEFAULT_TIMEOUT_MS = 120000;
const DEFAULT_HOLD_MS = 90 * 1000;
const DAILY_HOLD_MS = 30 * 60 * 1000;
const REJECTED_HOLD_MS = 30 * 60 * 1000;
const MAX_RETRY_AFTER_S = 3600;
const DAILY_LIMIT = /per day|daily/i;
const OPENROUTER_HEADERS = Object.freeze({ 'HTTP-Referer': 'https://github.com/Yeachan-Heo/oh-my-claudecode', 'X-Title': 'oh-my-claudecode' });

export class ProviderCallError extends Error {
  constructor(kind, message, { retryAt, code, status } = {}) {
    super(mask(message));
    this.name = 'ProviderCallError';
    this.kind = kind;
    if (retryAt !== undefined) this.retryAt = retryAt;
    if (code !== undefined) this.code = code;
    if (status !== undefined) this.status = status;
  }
}

const isOpenRouterHost = (baseUrl) => new URL(baseUrl).hostname === 'openrouter.ai';

/** The JSON body of one request. extraBody cannot change the fields the client sets (the file rejects such names). */
export function requestBodyOf(profile, messages) {
  const body = { model: profile.models[0], messages, stream: false };
  if (profile.reasoningEffort) body.reasoning_effort = profile.reasoningEffort;
  // The fallback models go in `models` only to openrouter.ai, which accepts them; another address gets the first model alone.
  if (profile.preset === 'openrouter' && isOpenRouterHost(profile.baseUrl) && profile.models.length > 1) body.models = profile.models.slice(1);
  return { ...body, ...profile.extraBody };
}

// The hold key: the first 16 hex characters of sha256 of the address and the slot. The key itself is never stored.
export const holdKeyOf = (baseUrl, slot) => createHash('sha256').update(`${baseUrl}\n${slot}`).digest('hex').slice(0, 16);

function readHold(file) {
  if (!existsSync(file)) return {};
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

// Writes the holds that still run; an expired one is dropped.
function writeHold(file, held, now) {
  const live = Object.fromEntries(Object.entries(held).filter(([, entry]) => entry && entry.until > now));
  mkdirSync(dirname(file), { recursive: true });
  atomicWriteFileSync(file, `${JSON.stringify(live)}\n`);
  return live;
}

// The hold of a 429: Retry-After in seconds (at most 3600), else 30 minutes for a daily limit, else 90 seconds.
function holdMsOf(reply) {
  const seconds = Number(reply.retryAfter);
  if (reply.retryAfter !== null && reply.retryAfter !== undefined && reply.retryAfter !== '' && Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds, MAX_RETRY_AFTER_S) * 1000;
  }
  return DAILY_LIMIT.test(reply.text) ? DAILY_HOLD_MS : DEFAULT_HOLD_MS;
}

// One POST. Resolves { ok, text, usage, model } or { status, retryAfter, text } for a non-2xx answer; throws ProviderCallError
// for a transport failure. redirect 'error': a redirect is not followed and fails the call.
async function send(profile, attempt, messages, { fetchImpl, timeoutMs }) {
  const headers = {
    'Content-Type': 'application/json',
    ...(profile.preset === 'openrouter' ? OPENROUTER_HEADERS : {}),
    ...(attempt.value ? { Authorization: `Bearer ${attempt.value}` } : {}),
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response;
    try {
      response = await fetchImpl(`${profile.baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(requestBodyOf(profile, messages)),
        redirect: 'error',
        signal: controller.signal,
      });
    } catch (error) {
      throw new ProviderCallError('retriable', `request failed: ${error?.name === 'AbortError' ? 'timeout' : error?.message ?? 'network error'}`);
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      return { status: response.status, retryAfter: response.headers?.get?.('retry-after') ?? null, text: String(text).slice(0, 2000) };
    }
    let body;
    try {
      body = await response.json();
    } catch (error) {
      // The body is read under the same timer: a timeout or a dropped connection here is a transport failure, not a bad answer.
      if (!(error instanceof SyntaxError)) throw new ProviderCallError('retriable', `request failed: ${error?.name === 'AbortError' ? 'timeout' : error?.message ?? 'network error'}`);
      throw new ProviderCallError('fatal', 'the response is not JSON', { status: response.status });
    }
    const content = body?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') throw new ProviderCallError('fatal', 'the response has no message content', { status: response.status });
    return { ok: true, text: content, usage: body.usage ?? null, model: typeof body.model === 'string' ? body.model : profile.model };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One chat call through the pool ([primary, fallback] from poolOf). `now` and `fetchImpl` are injectable for tests; `holdFile`
 * is the file of the holds (<omcRoot>/state/endpoint-hold.json). Resolves { text, usage, model, profile } where profile is the
 * name of the profile that answered.
 */
export async function complete({ pool, messages, env = process.env, fetchImpl = fetch, now = () => Date.now(), timeoutMs = DEFAULT_TIMEOUT_MS, holdFile }) {
  if (!holdFile) throw new ProviderCallError('fatal', 'the endpoint hold file is missing');
  const held = readHold(holdFile);
  let retryAt = Infinity;
  for (const profile of pool) {
    let attempts;
    try {
      attempts = keysFor(profile, env, profile.role);
    } catch (error) {
      throw new ProviderCallError('fatal', error.message, { code: error.code });
    }
    if (attempts.length === 0) attempts = [{ slot: 0, value: null }];
    for (const attempt of attempts) {
      const key = holdKeyOf(profile.baseUrl, attempt.slot);
      const until = held[key]?.until ?? 0;
      if (until > now()) {
        retryAt = Math.min(retryAt, until);
        continue;
      }
      const reply = await send(profile, attempt, messages, { fetchImpl, timeoutMs });
      if (reply.ok) return { text: reply.text, usage: reply.usage, model: reply.model, profile: profile.name };
      if (reply.status === 429) {
        const release = now() + holdMsOf(reply);
        held[key] = { until: release };
        writeHold(holdFile, held, now());
        retryAt = Math.min(retryAt, release);
        continue;
      }
      if (reply.status === 401) {
        // A rejected key is held for 30 minutes; the next key of the same profile, then the next profile, is tried now.
        const release = now() + REJECTED_HOLD_MS;
        held[key] = { until: release };
        writeHold(holdFile, held, now());
        retryAt = Math.min(retryAt, release);
        continue;
      }
      if (reply.status >= 500) throw new ProviderCallError('retriable', `HTTP ${reply.status}`);
      throw new ProviderCallError('fatal', `HTTP ${reply.status}`, { status: reply.status });
    }
  }
  throw new ProviderCallError('exhausted', 'every endpoint profile is held or rejected', { retryAt: retryAt === Infinity ? now() : retryAt });
}
