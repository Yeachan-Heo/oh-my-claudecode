import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error the hook library is plain .mjs with no type declarations
import { isAuthenticationError, isContextLimitStop, isUserAbort, stopReasonValues } from '../../../../scripts/lib/stop-reasons.mjs';
import * as src from '../index.js';

type SrcContext = Parameters<typeof src.isUserAbort>[0];

// Payloads read by the copies of the stop-reason checks. end_turn_reason is left out of the user-abort payloads: dev reads it
// only in src/hooks/todo-continuation, so the lib and src user-abort checks differ on that field, as they do on dev.
const SHARED_PAYLOADS: Array<Record<string, unknown>> = [
  { stop_reason: 401 },
  { stop_reason: 403 },
  { stop_reason: 429 },
  { stop_reason: 401, stopReason: 'cancel' },
  { stop_reason: '', stopReason: 'abort' },
  { stop_reason: 'authentication_error' },
  { stop_reason: 'user_cancel' },
  { stop_reason: 'context_limit' },
  { stop_reason: 'end_turn', reason: 'user_cancel' },
  { stop_reason: '', stopReason: '' },
];

const SWITCH = 'OMC_TODO_STOP_REASON_FIELDS';

describe('scripts/lib/stop-reasons.mjs with numeric stop reasons', () => {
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

  it('reads a numeric stop reason as text without throwing, with the switch unset', () => {
    delete process.env[SWITCH];

    expect(() => isUserAbort({ stop_reason: 401 })).not.toThrow();
    expect(() => isAuthenticationError({ stop_reason: 401 })).not.toThrow();
    expect(isUserAbort({ stop_reason: 401 })).toBe(false);
    expect(isAuthenticationError({ stop_reason: 401 })).toBe(true);
    expect(isContextLimitStop({ stop_reason: 429 })).toBe(false);
  });

  it('reads the first populated field of each pair as text, with the switch unset', () => {
    delete process.env[SWITCH];

    expect(stopReasonValues({ stop_reason: 401, stopReason: 'abort' })).toEqual(['401']);
    expect(stopReasonValues({ stop_reason: 'end_turn', stopReason: 'cancel' })).toEqual(['end_turn']);
    expect(stopReasonValues({ stop_reason: '', stopReason: 'abort' })).toEqual(['abort']);
    expect(stopReasonValues({ stop_reason: 429, end_turn_reason: 'Rate_Limit' })).toEqual(['429', 'rate_limit']);
    expect(stopReasonValues({ stop_reason: 429, reason: 'user_cancel' }, true)).toEqual(['429']);
  });

  it('gives the same answer as src/hooks/todo-continuation on the same payloads, with the switch unset', () => {
    delete process.env[SWITCH];

    for (const payload of SHARED_PAYLOADS) {
      const context = payload as unknown as SrcContext;
      expect(isUserAbort(payload)).toBe(src.isUserAbort(context));
      expect(isAuthenticationError(payload)).toBe(src.isAuthenticationError(context));
      expect(isContextLimitStop(payload)).toBe(src.isContextLimitStop(context));
    }
  });

  it('reads only the first populated field of a pair with the switch unset', () => {
    delete process.env[SWITCH];

    expect(isUserAbort({ stop_reason: 401, stopReason: 'cancel' })).toBe(false);
    expect(isUserAbort({ stop_reason: 'end_turn', stopReason: 'cancel' })).toBe(false);
    expect(isUserAbort({ stop_reason: '', stopReason: 'cancel' })).toBe(true);
  });

  it('reads the generic reason field next to a populated stop_reason with the switch set', () => {
    process.env[SWITCH] = '1';

    expect(isUserAbort({ stop_reason: 'end_turn', reason: 'user_cancel' })).toBe(true);
    expect(isUserAbort({ stop_reason: 401 })).toBe(false);
  });
});
