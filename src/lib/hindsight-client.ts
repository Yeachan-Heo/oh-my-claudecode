/**
 * Client of a Hindsight memory server (its HTTP API), used by the hindsight tools. Requests go through the memory egress of
 * the caller (security.disableExternalLLM), with a timeout and a cap on the reply size. The server and the bank come from the
 * OMC_HINDSIGHT_* variables. Error text is redacted before a caller shows it (redactHindsightText).
 */

import type { MemoryEgress } from '../../scripts/lib/memory-egress.mjs';
import { isOffRecordEgress } from '../../scripts/lib/off-record-gate.mjs';
import { redactTokens } from '../notifications/redact.js';
import { validateServiceUrl } from '../utils/ssrf-guard.js';
import { getProjectIdentifier } from './worktree-paths.js';

const DEFAULT_TIMEOUT_MS = 30_000;
const REPLY_MAX_BYTES = 8 * 1024 * 1024;
const ERROR_EXCERPT_CHARS = 300;

/** A non-2xx reply. `excerpt` is already redacted; a tool frames it as untrusted before showing it. */
export class HindsightHttpError extends Error {
  readonly status: number;
  readonly excerpt: string;

  constructor(status: number, excerpt: string) {
    super(`Hindsight returned HTTP ${status}`);
    this.name = 'HindsightHttpError';
    this.status = status;
    this.excerpt = excerpt;
  }
}
// A whole number of milliseconds that setTimeout accepts without overflow.
const TIMEOUT_PATTERN = /^[1-9]\d{0,8}$/;

export interface HindsightConfig {
  /** The base URL without a trailing slash. */
  baseUrl: string;
  apiKey: string | undefined;
  bank: string;
  timeoutMs: number;
  /** The gate of every request: under disableExternalLLM only a literal loopback address is reached. */
  egress: MemoryEgress;
}

/**
 * The settings of the server, read from the environment. `root` is the project that the default bank is taken from; `egress` is the
 * egress of the directory the requests are made from.
 */
export function loadHindsightConfig(root: string, egress: MemoryEgress): HindsightConfig {
  const baseUrl = process.env.OMC_HINDSIGHT_URL?.trim();
  if (!baseUrl) throw new Error('OMC_HINDSIGHT_URL is not set: set it to the base URL of the Hindsight server');
  const check = validateServiceUrl(baseUrl, { allowLoopbackHttp: true });
  if (!check.allowed) throw new Error(`OMC_HINDSIGHT_URL ${check.reason}`);
  return {
    baseUrl: baseUrl.replace(/\/+$/, ''),
    apiKey: process.env.OMC_HINDSIGHT_API_KEY || undefined,
    bank: process.env.OMC_HINDSIGHT_BANK?.trim() || defaultBank(root),
    timeoutMs: timeoutFromEnv(),
    egress,
  };
}

/** The project identifier with every character outside [A-Za-z0-9_-] replaced by "-": two projects with one name differ. */
function defaultBank(root: string): string {
  return getProjectIdentifier(root).replace(/[^A-Za-z0-9_-]/g, '-');
}

function timeoutFromEnv(): number {
  const raw = process.env.OMC_HINDSIGHT_TIMEOUT_MS?.trim();
  if (!raw) return DEFAULT_TIMEOUT_MS;
  if (!TIMEOUT_PATTERN.test(raw)) {
    throw new Error('OMC_HINDSIGHT_TIMEOUT_MS must be a positive whole number of milliseconds');
  }
  return Number(raw);
}

/**
 * Masks the secret shapes in `text` and the literal value of OMC_HINDSIGHT_API_KEY. Every error text that a tool returns
 * goes through this, so a key the server echoes back does not reach the model.
 */
export function redactHindsightText(text: string): string {
  const redacted = redactTokens(text, { keyShapes: true });
  const key = process.env.OMC_HINDSIGHT_API_KEY;
  return key ? redacted.split(key).join('****') : redacted;
}

/** Stores one memory in the bank. */
export async function retainMemory(config: HindsightConfig, content: string, context?: string): Promise<void> {
  await post(config, '/memories', { items: [{ content, ...(context === undefined ? {} : { context }) }] });
}

/** The texts of the memories that match `query`, in the order the server returns them. */
export async function recallMemories(config: HindsightConfig, query: string): Promise<string[]> {
  const reply = await post(config, '/memories/recall', { query });
  const results = isRecord(reply) && Array.isArray(reply.results) ? reply.results : undefined;
  if (!results) throw new Error('Hindsight recall reply has no results list');
  return results.map((item: unknown) => {
    const text = isRecord(item) ? item.text : undefined;
    if (typeof text !== 'string') throw new Error('Hindsight recall result has no text');
    return text;
  });
}

/** The server's answer to `query`, drawn from the bank. */
export async function reflect(config: HindsightConfig, query: string, context?: string): Promise<string> {
  const reply = await post(config, '/reflect', { query, ...(context === undefined ? {} : { context }) });
  const text = isRecord(reply) ? reply.text : undefined;
  if (typeof text !== 'string') throw new Error('Hindsight reflect reply has no text');
  return text;
}

/**
 * One POST to the bank path plus `suffix`. The request is aborted after the configured timeout, and that covers the
 * reading of the reply too. A reply over REPLY_MAX_BYTES is an error, and so is a non-2xx status (with the first 300
 * characters of the reply, redacted).
 */
async function post(config: HindsightConfig, suffix: string, body: unknown): Promise<unknown> {
  if (isOffRecordEgress({ sessionId: process.env.CLAUDE_CODE_SESSION_ID })) {
    throw new Error('This session is off-record: nothing is sent to Hindsight');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  try {
    const url = `${config.baseUrl}/v1/default/banks/${encodeURIComponent(config.bank)}${suffix}`;
    // Under disableExternalLLM the egress refuses before a connection opens, except for a literal loopback address.
    const response = await config.egress.fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
      // A redirect would repeat the POST, with its body, to a host that validateServiceUrl never checked.
      redirect: 'error',
    }, 'allow');
    const text = await readBounded(response);
    if (!response.ok) {
      const excerpt = redactHindsightText(text).slice(0, ERROR_EXCERPT_CHARS);
      throw new HindsightHttpError(response.status, excerpt);
    }
    if (text === '') return undefined;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error('Hindsight returned a reply that is not JSON');
    }
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(`Hindsight did not answer within ${config.timeoutMs} ms`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** The body as text, refused (and cut off) as soon as it passes REPLY_MAX_BYTES. */
async function readBounded(response: Response): Promise<string> {
  if (Number(response.headers.get('content-length') ?? 0) > REPLY_MAX_BYTES) {
    await response.body?.cancel();
    throw replyTooLarge();
  }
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
  return Buffer.concat(chunks).toString('utf8');
}

function replyTooLarge(): Error {
  return new Error('Hindsight reply is larger than 8 MiB');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
