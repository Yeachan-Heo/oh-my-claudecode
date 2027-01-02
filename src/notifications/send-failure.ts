/**
 * Whether a failed send may be repeated. `delivered: "unknown"` means the
 * message may already have reached the chat, so a repeat can duplicate it.
 * A failure that matches no rule is a permanent refusal: the rule functions
 * return `undefined` and the message must not be repeated.
 * This module imports nothing from the other notification modules.
 */

export interface RetryHint {
  delivered: "no" | "unknown";
  /** Wait before a repeat, from the platform's own retry hint; at most one hour. */
  afterMs?: number;
  /** The part of a split message whose outcome is unknown; set only when the message was split. `unsent` holds the parts after it. */
  uncertain?: string;
  /**
   * Parts of a split message that did not go out when a series stopped part way: from the first part not sent when
   * `delivered` is "no", and the parts after `uncertain` when it is "unknown".
   */
  unsent?: string[];
  /** The platform refused the key or token, so a repeat with the same one cannot succeed. */
  refusedKey?: true;
}

/**
 * The parts to send again after a failed series: `uncertain` first when there is one, then `unsent`.
 * Undefined when neither is set.
 */
export function partsToRepeat(retry: RetryHint): string[] | undefined {
  if (retry.uncertain === undefined) return retry.unsent;
  return [retry.uncertain, ...(retry.unsent ?? [])];
}

/** A connection-level failure that carries whether the message may have reached the chat. */
export class SendNetworkError extends Error {
  constructor(message: string, readonly retry: RetryHint) {
    super(message);
  }
}

const MAX_AFTER_MS = 60 * 60 * 1000;
const DECIMAL_SECONDS = /^\d+(\.\d+)?$/;

const SLACK_NO = new Set(["ratelimited", "service_unavailable"]);
const SLACK_REFUSED = new Set(["invalid_auth", "token_revoked", "account_inactive"]);
const SLACK_UNKNOWN = new Set(["internal_error", "fatal_error", "request_timeout"]);
const SLACK_CHAT_REFUSED = new Set(["channel_not_found", "not_in_channel", "is_archived"]);
const NETWORK_NO = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "UND_ERR_CONNECT_TIMEOUT",
]);
// These OS codes can also surface after the connection is up, during a write or response read, when the service may have accepted the message.
const CONNECT_PHASE_CODES = new Set(["ENETUNREACH", "EHOSTUNREACH", "ENETDOWN"]);
const PRE_CONNECT_SYSCALLS = new Set(["connect", "getaddrinfo"]);
const ASCTIME_DATE = /^[A-Za-z]{3} [A-Za-z]{3} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/;

/** Hint for an HTTP status. Statuses outside the table return `undefined`. */
export function httpRetry(status: number, info: { retryAfter?: string | null; body?: string } = {}): RetryHint | undefined {
  const afterMs = afterMsFrom(info.body, info.retryAfter);
  if (status === 401) return hint("no", afterMs, true);
  if (status === 429 || status === 503) return hint("no", afterMs);
  if (status === 408 || (status >= 500 && status <= 599)) return hint("unknown", afterMs);
  return undefined;
}

/**
 * What a refusal for good covers: the part it came with, or the whole chat, so every later part is refused too. A refusal
 * whose scope cannot be told from its code is "part". A part refusal of a split message may come with the retry hint of the
 * parts after it.
 */
export type RefusalScope = "part" | "chat";

/** Scope of a refusal by HTTP status: 403 and 404 mean the bot is out of the chat or the chat is gone. Other statuses refuse the part only. */
export function httpRefusalScope(status: number): RefusalScope {
  return status === 403 || status === 404 ? "chat" : "part";
}

/** Scope of a refusal by Slack `error` code: a channel the bot cannot post to refuses the whole chat. Other codes refuse the part only. */
export function slackRefusalScope(code: string | undefined): RefusalScope {
  return code !== undefined && SLACK_CHAT_REFUSED.has(code) ? "chat" : "part";
}

/** Hint for a Slack `error` code. Codes outside the table return `undefined`. */
export function slackRetry(code: string | undefined, retryAfter?: string | null): RetryHint | undefined {
  if (code === undefined) return undefined;
  const afterMs = secondsToMs(retryAfter);
  if (SLACK_REFUSED.has(code)) return hint("no", afterMs, true);
  if (SLACK_NO.has(code)) return hint("no", afterMs);
  if (SLACK_UNKNOWN.has(code)) return hint("unknown", afterMs);
  return undefined;
}

/** Hint for a thrown network error. The code is read from the error or from its cause. */
export function networkRetry(error: unknown): RetryHint {
  for (const source of [error, fieldsOf(error)?.cause]) {
    const fields = fieldsOf(source);
    const code = fields?.code;
    if (typeof code === "string") {
      const syscall = typeof fields?.syscall === "string" ? fields.syscall : undefined;
      if (code === "ETIMEDOUT" && syscall === "connect") return hint("no");
      if (NETWORK_NO.has(code)) return syscall === undefined || PRE_CONNECT_SYSCALLS.has(syscall) ? hint("no") : hint("unknown");
      if (CONNECT_PHASE_CODES.has(code) && syscall !== undefined && PRE_CONNECT_SYSCALLS.has(syscall)) return hint("no");
    }
    // An AggregateError of connection attempts: when every attempt was refused before its connection, none reached the chat.
    const attempts = fields?.errors;
    if (Array.isArray(attempts) && attempts.length > 0 && attempts.every((attempt: unknown) => networkRetry(attempt).delivered === "no")) {
      return hint("no");
    }
  }
  return hint("unknown");
}

/** The first valid wait of: Telegram's `parameters.retry_after`, Discord's `retry_after`, then `Retry-After` (seconds or an HTTP date). */
function afterMsFrom(body: string | undefined, retryAfter: string | null | undefined): number | undefined {
  const json = jsonFields(body);
  return secondsToMs(fieldsOf(json?.parameters)?.retry_after) ?? secondsToMs(json?.retry_after) ?? secondsToMs(retryAfter);
}

/**
 * Seconds as a JSON number or a decimal string, or an HTTP-date string (the retired forms included).
 * A date in the past is no wait, and any wait is capped at one hour. Anything else, and a negative or infinite value, is skipped.
 */
function secondsToMs(value: unknown): number | undefined {
  if (typeof value === "string" && !DECIMAL_SECONDS.test(value)) {
    if (!/[A-Za-z]/.test(value)) return undefined;
    // The asctime HTTP-date form has no timezone; HTTP dates are GMT, but Date.parse reads a bare date-time as local.
    const at = Date.parse(ASCTIME_DATE.test(value) ? `${value} GMT` : value);
    if (Number.isNaN(at)) return undefined;
    return Math.min(Math.max(at - Date.now(), 0), MAX_AFTER_MS);
  }
  const seconds = typeof value === "string" ? Number(value) : value;
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return undefined;
  return Math.min(Math.round(seconds * 1000), MAX_AFTER_MS);
}

function jsonFields(text: string | undefined): Record<string, unknown> | undefined {
  if (text === undefined) return undefined;
  try {
    return fieldsOf(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function fieldsOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

function hint(delivered: RetryHint["delivered"], afterMs?: number, refusedKey = false): RetryHint {
  const retry: RetryHint = { delivered };
  if (afterMs !== undefined) retry.afterMs = afterMs;
  if (refusedKey) retry.refusedKey = true;
  return retry;
}
