import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error the hook library is plain .mjs with no type declarations
import { isAuthenticationError, isContextLimitStop, isUserAbort } from '../../../../scripts/lib/stop-reasons.mjs';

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

  it('treats a numeric stop reason as unset without throwing, with the switch unset', () => {
    delete process.env[SWITCH];

    expect(() => isUserAbort({ stop_reason: 401 })).not.toThrow();
    expect(() => isAuthenticationError({ stop_reason: 401 })).not.toThrow();
    expect(isUserAbort({ stop_reason: 401 })).toBe(false);
    expect(isAuthenticationError({ stop_reason: 401 })).toBe(false);
    expect(isContextLimitStop({ stop_reason: 429 })).toBe(false);
  });

  it('falls through a numeric stop_reason to stopReason with the switch unset', () => {
    delete process.env[SWITCH];

    expect(isUserAbort({ stop_reason: 401, stopReason: 'cancel' })).toBe(true);
  });

  it('reads the generic reason field next to a populated stop_reason with the switch set', () => {
    process.env[SWITCH] = '1';

    expect(isUserAbort({ stop_reason: 'end_turn', reason: 'user_cancel' })).toBe(true);
    expect(isUserAbort({ stop_reason: 401 })).toBe(false);
  });
});
