// Classifies a failed provider worker run into one of FAILURE_CLASSES.
// Mirrors src/hud/usage-api.ts parseZaiResponse for the quota windows; the decision order below is fixed.
const { FAILURE_CLASSES, ACCOUNT_REASONS } = require('./vocab.cjs');

const SERVER_ERROR_CODES = [500, 502, 503, 504, 529];

const DEFAULT_QUOTA_RETRY_AFTER_SECONDS = 60;
// Texts the provider answers with when the account is out of quota (as in the gajae-code Anthropic adapter, MIT).
const DEFAULT_QUOTA_BODY_PATTERNS = [
  "request would exceed your account's rate limit",
  'out_of_credits',
  'credits_required',
];
// Bench of an account after a quota answer without retry-after: 5, 15, then 60 minutes for each earlier hit.
const QUOTA_BENCH_MS = [5, 15, 60].map((minutes) => minutes * 60_000);

// status: HTTP status of the failed call; providerCode: error code from the provider body;
// text: free text (API error message, transcript error field, worker output); quota: quota read result
// ({ data: { limits } } or a bare limits array); advisor: advisor status ('timeout' | 'error' | other).
function failureClass({ status, providerCode, text, quota, advisor } = {}, profile = {}) {
  // An advisor failure is not a provider failure or a worker failure.
  if (advisor === 'timeout' || advisor === 'error') return FAILURE_CLASSES.ADVISOR;

  const quotaCodes = profile.errorCodes?.quota ?? [];
  const throttleCodes = profile.errorCodes?.throttle ?? [];
  const exhausted = profile.quota?.exhaustedPercent ?? 100;
  const knownCodes = [...quotaCodes, ...throttleCodes];

  const textCode = typeof text === 'string'
    ? (/["']?code["']?\s*[:=]\s*["']?(\d{4})\b/i.exec(text)?.[1]
      ?? (knownCodes.length ? new RegExp(`\\b(${knownCodes.join('|')})\\b`).exec(text)?.[1] : undefined))
    : undefined;
  const code = Number(providerCode ?? textCode);

  // Quota codes: pause until the window resets, no retries.
  if (quotaCodes.includes(code)) return FAILURE_CLASSES.QUOTA;
  // A quota read after the failure that shows a window at or above the exhausted percentage.
  const windows = Array.isArray(quota?.data?.limits) ? quota.data.limits : Array.isArray(quota) ? quota : [];
  if (windows.some((limit) => Number(limit?.percentage) >= exhausted)) return FAILURE_CLASSES.QUOTA;
  // Billing errors from the transcript error field.
  if (typeof text === 'string' && /billing_error|credit balance is too low/i.test(text)) return FAILURE_CLASSES.QUOTA;

  if (Number(status) === 401 || Number(status) === 403
    || (typeof text === 'string' && /authentication_failed|invalid (api )?key|(?:API Error|HTTP)\s*:?\s*40[13]\b/i.test(text))) {
    return FAILURE_CLASSES.AUTH;
  }
  // Provider overload: throttle, not quota.
  if (throttleCodes.includes(code)) return FAILURE_CLASSES.THROTTLE;
  // A plain 429 from concurrency limits: retry, not pause.
  if (Number(status) === 429 || (typeof text === 'string' && /(?:API Error|HTTP)\s*:?\s*429\b/i.test(text))) {
    return FAILURE_CLASSES.THROTTLE;
  }
  if (SERVER_ERROR_CODES.includes(Number(status))
    || (typeof text === 'string' && new RegExp(`(?:API Error|HTTP)\\s*:?\\s*(?:${SERVER_ERROR_CODES.join('|')})\\b`, 'i').test(text))) {
    return FAILURE_CLASSES.INFRA;
  }
  return FAILURE_CLASSES.OTHER;
}

function headerValue(headers, name) {
  if (!headers) return undefined;
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return key === undefined ? undefined : headers[key];
}

// Seconds until a Retry-After value (integer seconds or an HTTP date); null when missing or unreadable.
function retryAfterSeconds(value, nowMs) {
  if (value === undefined || value === null) return null;
  const text = String(Array.isArray(value) ? value[0] : value).trim();
  if (/^\d+$/.test(text)) return Number(text);
  if (!/[A-Za-z]/.test(text)) return null; // an HTTP date has day and month names
  const at = Date.parse(text);
  return Number.isNaN(at) ? null : (at - nowMs) / 1000;
}

// Class of one provider answer for the account gate. Classes are the FAILURE_CLASSES values; reasons are ACCOUNT_REASONS.
// status: HTTP status; headers: response headers; body: decoded body text, matched but never returned;
// bodyHits: earlier body-pattern hits on this account (lengthen the bench); now: clock in ms.
// The unified-* header rules stay off until their header names and values are recorded (no table entries yet).
function responseClass({ status, headers, body, bodyHits = 0, now = Date.now() } = {}, profile = {}) {
  const code = Number(status);
  const text = typeof body === 'string' ? body : '';
  const account = (cls, reason, resetAt = null) => ({ class: cls, reason, scope: 'account', resetAt });
  const request = (cls, reason = null) => ({ class: cls, reason, scope: 'request', resetAt: null });
  const benchAfterHits = (hits) => QUOTA_BENCH_MS[Math.min(Math.max(Math.trunc(Number(hits)) || 0, 0), QUOTA_BENCH_MS.length - 1)];

  if (code === 401) return account(FAILURE_CLASSES.AUTH, null);
  if (code === 402) return account(FAILURE_CLASSES.QUOTA, ACCOUNT_REASONS.BILLING);

  const retryAfter = retryAfterSeconds(headerValue(headers, 'retry-after'), now);
  const retryAfterLimit = profile.accountPool?.quotaRetryAfterSeconds ?? DEFAULT_QUOTA_RETRY_AFTER_SECONDS;
  if (code === 429 && retryAfter !== null && retryAfter > retryAfterLimit) {
    return account(FAILURE_CLASSES.QUOTA, ACCOUNT_REASONS.RETRY_AFTER, now + retryAfter * 1000);
  }

  const bodyPatterns = profile.accountPool?.quotaBodyPatterns ?? DEFAULT_QUOTA_BODY_PATTERNS;
  if (code === 429 && bodyPatterns.some((pattern) => new RegExp(pattern, 'i').test(text))) {
    return account(FAILURE_CLASSES.QUOTA, ACCOUNT_REASONS.BODY_PATTERN, now + benchAfterHits(bodyHits));
  }

  // Provider error codes from the profile, for providers that send no retry-after.
  const quotaCodes = profile.errorCodes?.quota ?? [];
  const throttleCodes = profile.errorCodes?.throttle ?? [];
  if (quotaCodes.length && new RegExp(`\\b(${quotaCodes.join('|')})\\b`).test(text)) {
    return account(FAILURE_CLASSES.QUOTA, ACCOUNT_REASONS.BODY_PATTERN, now + benchAfterHits(bodyHits));
  }
  if (throttleCodes.length && new RegExp(`\\b(${throttleCodes.join('|')})\\b`).test(text)) {
    return request(FAILURE_CLASSES.THROTTLE);
  }

  if (code === 429) return request(FAILURE_CLASSES.THROTTLE);
  if (code === 403) return request(FAILURE_CLASSES.OTHER, ACCOUNT_REASONS.FORBIDDEN);
  if (code >= 500 && code <= 599) return request(FAILURE_CLASSES.INFRA);
  return request(FAILURE_CLASSES.OTHER);
}

module.exports = { failureClass, responseClass, SERVER_ERROR_CODES };
