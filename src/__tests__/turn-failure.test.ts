import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { describeFailureText, describeTurnFailure } from '../../scripts/lib/turn-failure.mjs';
import { recordChannelStreamRow } from '../../scripts/lib/progress-draft.mjs';

const SAVED: Record<string, string | undefined> = {};
const KEYS = ['HOME', 'USERPROFILE', 'OMC_HOME', 'OMC_STATE_DIR'];

let base: string;
let home: string;
let proj: string;

beforeEach(() => {
  for (const key of KEYS) SAVED[key] = process.env[key];
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'turn-failure-')));
  home = join(base, 'home');
  proj = join(base, 'project');
  mkdirSync(home);
  mkdirSync(proj);
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.OMC_HOME = home;
  process.env.OMC_STATE_DIR = join(base, 'omc-state');
});

afterEach(() => {
  for (const key of KEYS) {
    if (SAVED[key] === undefined) delete process.env[key];
    else process.env[key] = SAVED[key];
  }
  rmSync(base, { recursive: true, force: true });
});

describe('describeTurnFailure: rate limits', () => {
  it('names a session limit and keeps the reset time as the message shows it', () => {
    expect(
      describeTurnFailure({ error: 'rate_limit', last_assistant_message: "You've hit your session limit · resets 3:45pm" }),
    ).toEqual({
      code: 'rate_limit',
      reason: 'session limit reached',
      reset: '3:45pm',
      sentence: 'Turn stopped: session limit reached, resets 3:45pm.',
    });
  });

  it('names a weekly limit with a day and a time as the reset', () => {
    expect(describeTurnFailure({ error: 'rate_limit', last_assistant_message: 'weekly limit · resets Mon 12:00am' }).sentence).toBe(
      'Turn stopped: weekly limit reached, resets Mon 12:00am.',
    );
  });

  it.each(['Opus', 'Sonnet'])('names a %s limit', (kind) => {
    expect(describeTurnFailure({ error: 'rate_limit', last_assistant_message: `You've hit your ${kind} limit · resets 5pm` }).sentence).toBe(
      `Turn stopped: ${kind} limit reached, resets 5pm.`,
    );
  });

  it('gives a plain usage limit when the message names no kind', () => {
    expect(describeTurnFailure({ error: 'rate_limit', last_assistant_message: "You've hit your limit · resets 3:45pm" }).sentence).toBe(
      'Turn stopped: usage limit reached, resets 3:45pm.',
    );
  });

  it('takes the reset time from error_details when the last message names none', () => {
    expect(
      describeTurnFailure({ error: 'rate_limit', last_assistant_message: 'rate limited', error_details: 'session limit, resets at 9am' }),
    ).toMatchObject({ reset: '9am', sentence: 'Turn stopped: session limit reached, resets 9am.' });
  });

  it('keeps a relative reset time that counts hours from now', () => {
    expect(describeTurnFailure({ error: 'rate_limit', last_assistant_message: "You've hit your session limit · resets in 5 hours" })).toEqual({
      code: 'rate_limit',
      reason: 'session limit reached',
      reset: 'in 5 hours',
      sentence: 'Turn stopped: session limit reached, resets in 5 hours.',
    });
  });

  it('keeps a reset on the next day with a clock time', () => {
    expect(describeTurnFailure({ error: 'rate_limit', last_assistant_message: "You've hit your session limit · resets tomorrow at 9am" }).sentence).toBe(
      'Turn stopped: session limit reached, resets tomorrow at 9am.',
    );
  });

  it.each(['midnight', 'noon'])('keeps a reset at %s', (time) => {
    expect(describeTurnFailure({ error: 'rate_limit', last_assistant_message: `You've hit your session limit · resets ${time}` }).reset).toBe(time);
  });

  it('gives no reset when a rate limit says "in" without a number', () => {
    expect(describeTurnFailure({ error: 'rate_limit', last_assistant_message: "You've hit your session limit · resets in the morning" }).reset).toBeNull();
  });

  it('gives no reset when a rate limit names no time', () => {
    expect(describeTurnFailure({ error: 'rate_limit', last_assistant_message: "You've hit your session limit · resets soon" })).toEqual({
      code: 'rate_limit',
      reason: 'session limit reached',
      reset: null,
      sentence: 'Turn stopped: session limit reached.',
    });
  });
});

describe('describeTurnFailure: the code table', () => {
  it.each([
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
  ])('gives %s its reason', (error, reason) => {
    expect(describeTurnFailure({ error, last_assistant_message: 'API Error: 500 internal' })).toEqual({
      code: error,
      reason,
      reset: null,
      sentence: `Turn stopped: ${reason}.`,
    });
  });

  it('does not take a reset from a server error where "reset" is a word of the error text', () => {
    const message = 'API Error: 503 upstream connect error or disconnect/reset before headers. reset reason: connection termination';
    expect(describeTurnFailure({ error: 'server_error', last_assistant_message: message })).toEqual({
      code: 'server_error',
      reason: 'the Claude service failed, try again in a few minutes',
      reset: null,
      sentence: 'Turn stopped: the Claude service failed, try again in a few minutes.',
    });
  });

  it('never adds a reset to a failure whose message names none', () => {
    const sentence = describeTurnFailure({ error: 'server_error', last_assistant_message: 'API Error: 500' }).sentence;
    expect(sentence).not.toContain('resets');
  });

  it('gives an unknown code the generic reason', () => {
    expect(describeTurnFailure({ error: 'something_new' })).toEqual({
      code: 'something_new',
      reason: 'an API error without a known reason',
      reset: null,
      sentence: 'Turn stopped: an API error without a known reason.',
    });
  });

  it('gives a failure without any code the generic reason', () => {
    expect(describeTurnFailure({})).toEqual({
      code: null,
      reason: 'an API error without a known reason',
      reset: null,
      sentence: 'Turn stopped: an API error without a known reason.',
    });
  });
});

describe('describeFailureText', () => {
  it('recognizes a rate limit text', () => {
    expect(describeFailureText("You've hit your session limit · resets 3:45pm")).toEqual({
      code: 'rate_limit',
      reason: 'session limit reached',
      reset: '3:45pm',
      sentence: 'Turn stopped: session limit reached, resets 3:45pm.',
    });
  });

  it('returns null for a text that is not a rate limit, and for an empty one', () => {
    expect(describeFailureText('API Error: 500 internal server error')).toBeNull();
    expect(describeFailureText('')).toBeNull();
    expect(describeFailureText(undefined)).toBeNull();
  });
});

describe('channel stream error row', () => {
  const sessionRow = (sid: string): Record<string, unknown> => {
    const pointer = JSON.parse(readFileSync(join(home, 'state', 'channel-stream', `${sid}.json`), 'utf8')) as { progressPath: string };
    const [row] = readFileSync(pointer.progressPath, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    return row;
  };

  it('keeps the error field and adds the failure sentence', () => {
    const data = {
      session_id: 'turn-failure-row',
      cwd: proj,
      error: 'rate_limit',
      last_assistant_message: "You've hit your session limit · resets 3:45pm",
    };
    expect(recordChannelStreamRow('StopFailure', data, proj, { OMC_CHANNEL_STREAM: 'blocks' })).toBe(true);
    expect(sessionRow('turn-failure-row')).toMatchObject({
      kind: 'error',
      error: 'rate_limit',
      failure: 'Turn stopped: session limit reached, resets 3:45pm.',
    });
    expect(sessionRow('turn-failure-row')).not.toHaveProperty('deferred');
  });

  it('marks the row deferred when the worker id of a Claude pool worker is set', () => {
    const data = { session_id: 'turn-failure-deferred', cwd: proj, error: 'billing_error' };
    recordChannelStreamRow('StopFailure', data, proj, { OMC_CHANNEL_STREAM: 'blocks', OMC_ACCOUNTS_WORKER_ID: 'worker-1' });
    expect(sessionRow('turn-failure-deferred')).toMatchObject({
      kind: 'error',
      failure: 'Turn stopped: the account has no credit or reached its spend limit.',
      deferred: true,
    });
  });

  it('gives a row without an error code the generic sentence', () => {
    recordChannelStreamRow('StopFailure', { session_id: 'turn-failure-old', cwd: proj }, proj, { OMC_CHANNEL_STREAM: 'blocks' });
    expect(sessionRow('turn-failure-old')).toMatchObject({
      kind: 'error',
      failure: 'Turn stopped: an API error without a known reason.',
    });
  });
});
