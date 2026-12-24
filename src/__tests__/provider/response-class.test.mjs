/* global process */
// Response classes of the account gate: decision table of responseClass.
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { responseClass } = require('../../../scripts/provider/lib/failure-class.cjs');
const { FAILURE_CLASSES, ACCOUNT_REASONS } = require('../../../scripts/provider/lib/vocab.cjs');

const NOW = Date.UTC(2026, 11, 16, 12, 0, 0);
const MINUTE = 60_000;
const LIMIT_BODY = '{"type":"error","error":{"type":"rate_limit_error","message":"request would exceed your account\'s rate limit"}}';
const profile = { errorCodes: { quota: [1308], throttle: [1305] } };

const at = (extra = {}, p = {}) => responseClass({ status: 429, headers: {}, body: '', now: NOW, ...extra }, p);

describe.skipIf(process.platform === 'win32')('provider response classes', () => {
  it('reason vocabulary holds exactly the reasons added for the account gate', () => {
    expect(Object.values(ACCOUNT_REASONS).sort()).toEqual([
      'auth_rejected', 'billing', 'body_pattern', 'fallback_profile', 'forbidden', 'rate_limit', 'retry_after', 'throttle_limit', 'unified_rejected',
    ]);
  });

  it('(1) 401 is auth on the account; 402 is quota for billing on the account without a reset time', () => {
    expect(at({ status: 401 })).toEqual({ class: FAILURE_CLASSES.AUTH, reason: null, scope: 'account', resetAt: null });
    expect(at({ status: 402 })).toEqual({ class: FAILURE_CLASSES.QUOTA, reason: ACCOUNT_REASONS.BILLING, scope: 'account', resetAt: null });
  });

  it('(2) 429 with retry-after above the threshold (default 60 s) is quota until now plus retry-after', () => {
    expect(at({ headers: { 'retry-after': '251000' } })).toEqual({
      class: FAILURE_CLASSES.QUOTA, reason: ACCOUNT_REASONS.RETRY_AFTER, scope: 'account', resetAt: NOW + 251000 * 1000,
    });
    expect(at({ headers: { 'retry-after': '61' } }).resetAt).toBe(NOW + 61 * 1000);
    expect(at({ headers: { 'Retry-After': '61' } }).reason).toBe(ACCOUNT_REASONS.RETRY_AFTER);
  });

  it('(2b) retry-after equal to the threshold is not above it; the threshold comes from the profile', () => {
    expect(at({ headers: { 'retry-after': '60' } }).class).toBe(FAILURE_CLASSES.THROTTLE);
    const custom = { accountPool: { quotaRetryAfterSeconds: 300 } };
    expect(at({ headers: { 'retry-after': '300' } }, custom).class).toBe(FAILURE_CLASSES.THROTTLE);
    expect(at({ headers: { 'retry-after': '301' } }, custom).resetAt).toBe(NOW + 301 * 1000);
  });

  it('(2c) retry-after as an HTTP date in the future counts; a past date or unreadable value does not', () => {
    const later = new Date(NOW + 120 * 1000).toUTCString();
    expect(at({ headers: { 'retry-after': later } })).toMatchObject({ class: FAILURE_CLASSES.QUOTA, resetAt: NOW + 120 * 1000 });
    expect(at({ headers: { 'retry-after': new Date(NOW - 120 * 1000).toUTCString() } }).class).toBe(FAILURE_CLASSES.THROTTLE);
    expect(at({ headers: { 'retry-after': 'soon' } }).class).toBe(FAILURE_CLASSES.THROTTLE);
  });

  it('(3) 429 whose body matches a default pattern is quota for the account; the bench grows 5, 15, 60 minutes', () => {
    const expected = [
      [0, 5 * MINUTE], [1, 15 * MINUTE], [2, 60 * MINUTE], [7, 60 * MINUTE],
    ];
    for (const [bodyHits, delay] of expected) {
      expect(at({ body: LIMIT_BODY, bodyHits })).toEqual({
        class: FAILURE_CLASSES.QUOTA, reason: ACCOUNT_REASONS.BODY_PATTERN, scope: 'account', resetAt: NOW + delay,
      });
    }
  });

  it('(3b) the default patterns are case-insensitive and cover out_of_credits and credits_required', () => {
    expect(at({ body: 'REQUEST WOULD EXCEED YOUR ACCOUNT\'S RATE LIMIT' }).reason).toBe(ACCOUNT_REASONS.BODY_PATTERN);
    expect(at({ body: '{"error":"out_of_credits"}' }).reason).toBe(ACCOUNT_REASONS.BODY_PATTERN);
    expect(at({ body: '{"error":"credits_required"}' }).reason).toBe(ACCOUNT_REASONS.BODY_PATTERN);
  });

  it('(3c) profile quotaBodyPatterns replace the defaults; body patterns apply to 429 only', () => {
    const custom = { accountPool: { quotaBodyPatterns: ['daily cap'] } };
    expect(at({ body: 'daily cap reached' }, custom).reason).toBe(ACCOUNT_REASONS.BODY_PATTERN);
    expect(at({ body: LIMIT_BODY }, custom).class).toBe(FAILURE_CLASSES.THROTTLE);
    expect(responseClass({ status: 500, headers: {}, body: LIMIT_BODY, now: NOW }, {}).class).toBe(FAILURE_CLASSES.INFRA);
  });

  it('(3d) retry-after decides before the body pattern', () => {
    expect(at({ body: LIMIT_BODY, headers: { 'retry-after': '120' } })).toMatchObject({ reason: ACCOUNT_REASONS.RETRY_AFTER, resetAt: NOW + 120 * 1000 });
    expect(at({ body: LIMIT_BODY, headers: { 'retry-after': '10' } })).toMatchObject({ reason: ACCOUNT_REASONS.BODY_PATTERN, resetAt: NOW + 5 * MINUTE });
  });

  it('(4) provider error code from the profile on a 429 without headers is quota through the body ladder; a throttle code is throttle', () => {
    expect(at({ body: '{"error":{"code":"1308"}}' }, profile)).toMatchObject({ class: FAILURE_CLASSES.QUOTA, reason: ACCOUNT_REASONS.BODY_PATTERN, resetAt: NOW + 5 * MINUTE });
    expect(at({ body: '{"error":{"code":"1305"}}' }, profile)).toEqual({ class: FAILURE_CLASSES.THROTTLE, reason: null, scope: 'request', resetAt: null });
    expect(at({ body: '{"error":{"code":"1308"}}' }, {}).class).toBe(FAILURE_CLASSES.THROTTLE);
  });

  it('(5) a 429 without retry-after and without a pattern is throttle for the request only', () => {
    expect(at({ body: 'slow down' })).toEqual({ class: FAILURE_CLASSES.THROTTLE, reason: null, scope: 'request', resetAt: null });
  });

  it('(5b) the unified rules are off until they are recorded: a rejected unified header alone does not make quota', () => {
    expect(at({ headers: { 'anthropic-ratelimit-unified-status': 'rejected' } }).class).toBe(FAILURE_CLASSES.THROTTLE);
  });

  it('(6) 403 is other for forbidden on the request only', () => {
    expect(at({ status: 403, body: 'forbidden' })).toEqual({ class: FAILURE_CLASSES.OTHER, reason: ACCOUNT_REASONS.FORBIDDEN, scope: 'request', resetAt: null });
  });

  it('(7) 5xx, including 529, is infra for the request only', () => {
    for (const status of [500, 502, 503, 529]) {
      expect(responseClass({ status, now: NOW }, {})).toEqual({ class: FAILURE_CLASSES.INFRA, reason: null, scope: 'request', resetAt: null });
    }
  });

  it('(8) anything else is other with no reason', () => {
    expect(responseClass({ status: 400, now: NOW }, {})).toEqual({ class: FAILURE_CLASSES.OTHER, reason: null, scope: 'request', resetAt: null });
    expect(responseClass({}, {})).toEqual({ class: FAILURE_CLASSES.OTHER, reason: null, scope: 'request', resetAt: null });
  });

  it('(9) the result carries reasons and times only, never the provider body', () => {
    expect(JSON.stringify(at({ body: LIMIT_BODY }))).not.toContain('rate limit');
  });
});
