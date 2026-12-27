import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  isAuthenticationError,
  isExplicitCancelCommand,
  isRateLimitStop,
  isUserAbort,
} from '../index.js';

const SWITCH = 'OMC_TODO_STOP_REASON_FIELDS';

describe('stop reason matching and OMC_TODO_STOP_REASON_FIELDS', () => {
  let originalSwitch: string | undefined;

  beforeEach(() => {
    originalSwitch = process.env[SWITCH];
  });

  afterEach(() => {
    if (originalSwitch === undefined) {
      delete process.env[SWITCH];
    } else {
      process.env[SWITCH] = originalSwitch;
    }
  });

  describe('with the switch unset, the first populated field of each pair counts, lowercased and without normalisation', () => {
    beforeEach(() => {
      delete process.env[SWITCH];
    });

    it('does not normalise hyphens or spaces in rate-limit, auth and cancel reasons', () => {
      expect(isRateLimitStop({ stop_reason: 'rate-limit' })).toBe(false);
      expect(isRateLimitStop({ stop_reason: 'Rate Limited' })).toBe(false);
      expect(isAuthenticationError({ stop_reason: 'authentication-error' })).toBe(false);
      expect(isAuthenticationError({ stop_reason: 'Invalid Token' })).toBe(false);
      expect(isExplicitCancelCommand({ stop_reason: 'user-cancel' })).toBe(false);
      expect(isExplicitCancelCommand({ stopReason: 'Cancel Force' })).toBe(false);
      expect(isUserAbort({ stop_reason: 'user-cancel' })).toBe(false);
    });

    it('does not read the generic reason field in user-abort, explicit-cancel, rate-limit or auth checks', () => {
      expect(isUserAbort({ reason: 'user_cancel' })).toBe(false);
      expect(isExplicitCancelCommand({ reason: 'cancel' })).toBe(false);
      expect(isRateLimitStop({ reason: 'rate_limit' })).toBe(false);
      expect(isRateLimitStop({ reason: 'Task complete: capacity planning done' })).toBe(false);
      expect(isAuthenticationError({ reason: 'finished 4032 lines' })).toBe(false);
    });

    it('reads a numeric stop reason as text without throwing', () => {
      expect(isRateLimitStop({ stop_reason: 429 as unknown as string })).toBe(true);
      expect(isAuthenticationError({ stop_reason: 401 as unknown as string })).toBe(true);
      expect(isAuthenticationError({ stop_reason: 403 as unknown as string })).toBe(true);
      expect(isUserAbort({ stop_reason: 401 as unknown as string })).toBe(false);
      expect(isExplicitCancelCommand({ stop_reason: 1 as unknown as string })).toBe(false);
    });

    it('reads only the first populated field of a pair, and lets an empty one fall through', () => {
      expect(isUserAbort({ stop_reason: 401 as unknown as string, stopReason: 'cancel' })).toBe(false);
      expect(isUserAbort({ stop_reason: 'end_turn', stopReason: 'cancel' })).toBe(false);
      expect(isUserAbort({ stop_reason: '', stopReason: 'abort' })).toBe(true);
      expect(isRateLimitStop({ stop_reason: '', stopReason: 'rate_limit' })).toBe(true);
      expect(isExplicitCancelCommand({ stop_reason: 1 as unknown as string, stopReason: 'cancel' })).toBe(false);
    });
  });

  describe('with OMC_TODO_STOP_REASON_FIELDS=1, the branch matching is used', () => {
    beforeEach(() => {
      process.env[SWITCH] = '1';
    });

    it('normalises hyphens and spaces in rate-limit, auth and cancel reasons', () => {
      expect(isRateLimitStop({ stop_reason: 'rate-limit' })).toBe(true);
      expect(isRateLimitStop({ stop_reason: 'Rate Limited' })).toBe(true);
      expect(isAuthenticationError({ stop_reason: 'authentication-error' })).toBe(true);
      expect(isAuthenticationError({ stop_reason: 'Invalid Token' })).toBe(true);
      expect(isExplicitCancelCommand({ stop_reason: 'user-cancel' })).toBe(true);
      expect(isExplicitCancelCommand({ stopReason: 'Cancel Force' })).toBe(true);
      expect(isUserAbort({ stop_reason: 'user-cancel' })).toBe(true);
    });

    it('reads the generic reason field in user-abort and explicit-cancel checks only', () => {
      expect(isUserAbort({ reason: 'user_cancel' })).toBe(true);
      expect(isExplicitCancelCommand({ reason: 'cancel' })).toBe(true);
      expect(isRateLimitStop({ reason: 'rate_limit' })).toBe(false);
      expect(isRateLimitStop({ reason: 'Task complete: capacity planning done' })).toBe(false);
      expect(isAuthenticationError({ reason: 'finished 4032 lines' })).toBe(false);
    });

    it('lets an empty stop_reason fall through to stopReason', () => {
      expect(isRateLimitStop({ stop_reason: '', stopReason: 'rate_limit' })).toBe(true);
      expect(isUserAbort({ stop_reason: '', stopReason: 'cancel' })).toBe(true);
      expect(isExplicitCancelCommand({ stop_reason: '', stopReason: 'cancel' })).toBe(true);
    });

    it('matches a numeric HTTP status as text, and user-abort ignores it without throwing', () => {
      expect(isRateLimitStop({ stop_reason: 429 as unknown as string })).toBe(true);
      expect(isAuthenticationError({ stop_reason: 401 as unknown as string })).toBe(true);
      expect(isUserAbort({ stop_reason: 401 as unknown as string })).toBe(false);
    });

    it('reads the generic reason field next to a populated stop_reason', () => {
      expect(isUserAbort({ stop_reason: 'end_turn', reason: 'user_cancel' })).toBe(true);
    });
  });
});
