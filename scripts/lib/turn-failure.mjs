/**
 * The one-sentence reason of a turn that ended in an API error, for the chat. Pure: no imports, no I/O.
 * `error` is the StopFailure error code. `reset` is the time the message names, kept as the message shows it.
 */

const REASON_BY_CODE = new Map([
  ['billing_error', 'the account has no credit or reached its spend limit'],
  ['authentication_failed', 'Claude could not sign in'],
  ['oauth_org_not_allowed', 'this account may not use this organization'],
  ['account_on_hold', 'the account is on hold'],
  ['verification_required', 'the account needs verification'],
  ['cloud_credential_error', 'the cloud credentials were refused'],
  ['server_error', 'the Claude service failed, try again in a few minutes'],
  ['overloaded', 'the Claude service failed, try again in a few minutes'],
  ['model_not_found', 'the selected model is not available'],
  ['invalid_request', 'the request was refused as invalid'],
  ['max_output_tokens', 'the answer reached the output limit'],
]);
const UNKNOWN_REASON = 'an API error without a known reason';
const RESET = /\bresets?\s+(?:at\s+)?([A-Za-z0-9:,()\/_+ -]{1,60})/gi;
// A reset time names a clock time, a relative time ("in 5 hours", "tomorrow", "midnight", "noon"), or a day or month,
// as a limit message gives it.
const RESET_TIME = /^(?:(?:at|on)\s+)?(?:\d|in\s+\d|(?:tomorrow|midnight|noon)\b|(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)(?:day)?|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*)\b)/i;
const LIMIT = /\blimit\b/i;
const LIMIT_KIND = /\b(session|weekly|Opus|Sonnet)\b/i;
const RATE_LIMIT_TEXT = /\bhit your\b[^\n]*\blimit\b|\busage limit reached\b/i;

const isText = (value) => typeof value === 'string' && value.trim() !== '';

/** The reason of a rate limit: the kind word that stands before the first "limit" of a message, else a plain usage limit. */
function rateLimitReason(texts) {
  for (const text of texts) {
    const limit = LIMIT.exec(text);
    if (!limit) continue;
    const kind = LIMIT_KIND.exec(text.slice(0, limit.index));
    if (kind) return `${kind[1]} limit reached`;
  }
  return 'usage limit reached';
}

/**
 * The first reset time that a message names, trimmed, or null. A reset word counts only in a limit message (or for a rate_limit
 * code), and only when a time (clock, relative, or a day) follows it: "reset" in an error text is not a reset time.
 */
function resetOf(texts, rateLimit) {
  for (const text of texts) {
    if (!rateLimit && !LIMIT.test(text)) continue;
    for (const match of text.matchAll(RESET)) {
      const reset = match[1].trim();
      if (RESET_TIME.test(reset)) return reset;
    }
  }
  return null;
}

/**
 * The reason and the sentence for a turn that failed with the given StopFailure fields. `last_assistant_message` is looked
 * at before `error_details` for a reset time and for the kind of a rate limit.
 */
export function describeTurnFailure({ error, error_details, last_assistant_message } = {}) {
  const texts = [last_assistant_message, error_details].filter(isText);
  const code = typeof error === 'string' && error !== '' ? error : null;
  const reason = code === 'rate_limit' ? rateLimitReason(texts) : (REASON_BY_CODE.get(code) ?? UNKNOWN_REASON);
  const reset = resetOf(texts, code === 'rate_limit');
  const sentence = reset === null ? `Turn stopped: ${reason}.` : `Turn stopped: ${reason}, resets ${reset}.`;
  return { code, reason, reset, sentence };
}

/** The same shape for a message text alone: a rate limit text gives the rate limit, any other text gives null. */
export function describeFailureText(text) {
  if (!isText(text) || !RATE_LIMIT_TEXT.test(text)) return null;
  return describeTurnFailure({ error: 'rate_limit', last_assistant_message: text });
}
