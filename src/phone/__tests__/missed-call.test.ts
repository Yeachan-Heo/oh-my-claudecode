import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IngressRequest } from '../../ingress/http.js';
import { twilioSignature } from '../../voice/calls/twilio.js';
import type { CallResult } from '../call.js';
import { readPhoneConfig, writePhoneConfig, type PhoneConfig } from '../config.js';
import {
  MISSED_CALL_DELAY_MS,
  MISSED_CALL_HOUR_LIMIT,
  MISSED_CALL_PATH,
  TwilioRejectedError,
  createMissedCallReceiver,
  detachedReceiver,
  disableMissedCall,
  enableMissedCall,
  keepMissedCallReceiver,
  missedCallAuthToken,
  missedCallReason,
  missedCallStatus,
  probeAddress,
  runMissedCallKeeper,
  startMissedCallReceiver,
  twilioNumbers,
  type MissedCallDeps,
  type NumberSettings,
} from '../missed-call.js';
import { phonePaths } from '../paths.js';
import { writeSecrets } from '../secrets.js';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

// Made-up numbers and tokens only.
const ACCOUNT = 'AC00000000000000000000000000000001';
const TOKEN = 'token-test-0000000000000001';
const SID = 'PN00000000000000000000000000000001';
const FROM = '+48500100300';
const OWNER = '+48500100200';
const OTHER = '+48600100400';
const OLD_URL = 'https://old-hook.example.test/voice';
const PUBLIC = 'https://phone.example.test';
const HOUR_MS = 3_600_000;
const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'OMC_HOME',
  'XDG_RUNTIME_DIR',
  'CLAUDE_CONFIG_DIR',
  'OMC_TWILIO_AUTH_TOKEN',
  'OMC_SECRETS_HELPER',
  'OMC_SECRETS_OP',
] as const;
const saved: Record<string, string | undefined> = {};
let root: string;

beforeEach(() => {
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-missed-call-')));
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.OMC_HOME = join(root, 'omc');
  process.env.XDG_RUNTIME_DIR = join(root, 'runtime');
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  for (const key of ['OMC_TWILIO_AUTH_TOKEN', 'OMC_SECRETS_HELPER', 'OMC_SECRETS_OP'] as const) delete process.env[key];
  writePhoneConfig({ accountId: ACCOUNT, from: FROM, ownerNumber: OWNER, language: 'pl-PL' });
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(root, { recursive: true, force: true });
});

const copyPath = (): string => join(phonePaths().runDir, 'missed-call-number.json');

/** The Twilio calls, the receiver process and the probe, all recorded in one log in the order they run. */
function fakes(log: string[], settings: Partial<NumberSettings> = {}) {
  const number: NumberSettings = { sid: SID, voiceUrl: OLD_URL, voiceMethod: 'GET', trunkSid: '', appManaged: false, ...settings };
  const find = vi.fn(async (_number: string) => {
    log.push('find');
    return { ...number };
  });
  const update = vi.fn(async (_sid: string, _voice: { url: string; method: string }) => {
    log.push(existsSync(copyPath()) ? 'update-with-copy' : 'update-without-copy');
  });
  let up = false;
  const start = vi.fn(async () => {
    log.push('start');
    up = true;
  });
  const stop = vi.fn(async () => {
    log.push('stop');
    up = false;
  });
  const probe = vi.fn(async (_address: string, _to: string) => {
    log.push('probe');
  });
  const deps: MissedCallDeps = {
    twilio: { find, update },
    receiver: { running: () => up, start, stop },
    probe,
  };
  return { deps, find, update, start, stop, probe, isUp: () => up };
}

describe('enabling the missed call', () => {
  it('starts the receiver, checks the address, saves the copy, and only then changes the number', async () => {
    const log: string[] = [];
    const { deps, update } = fakes(log);

    expect(await enableMissedCall(PUBLIC, deps)).toMatchObject({ ok: true });

    expect(log).toEqual(['find', 'start', 'probe', 'update-with-copy']);
    expect(update).toHaveBeenCalledWith(SID, { url: `${PUBLIC}${MISSED_CALL_PATH}`, method: 'POST' });
    expect(JSON.parse(readFileSync(copyPath(), 'utf8'))).toEqual({ sid: SID, voiceUrl: OLD_URL, voiceMethod: 'GET' });
    expect(readPhoneConfig()).toMatchObject({ missedCall: true, publicBaseUrl: PUBLIC });
    expect(missedCallStatus({ receiver: deps.receiver })).toEqual({ on: true, receiverRunning: true });
  });

  it('refuses a number that a Twilio application answers, before anything starts or changes', async () => {
    const log: string[] = [];
    const { deps, update } = fakes(log, { appManaged: true });

    const outcome = await enableMissedCall(PUBLIC, deps);

    expect(outcome).toMatchObject({ ok: false, reason: 'app_managed' });
    expect(log).toEqual(['find']);
    expect(update).not.toHaveBeenCalled();
    expect(readPhoneConfig().missedCall).toBe(false);
  });

  it('refuses a number the account does not have, and changes nothing', async () => {
    const log: string[] = [];
    const { deps, find } = fakes(log);
    find.mockRejectedValueOnce(new Error('the number is not in this Twilio account'));

    expect(await enableMissedCall(PUBLIC, deps)).toMatchObject({ ok: false, reason: 'number' });
    expect(log).toEqual([]);
    expect(readPhoneConfig().missedCall).toBe(false);
  });

  it('does not change the number when the address check fails, and stops the receiver it started', async () => {
    const log: string[] = [];
    const { deps, update, probe, isUp } = fakes(log);
    probe.mockImplementationOnce(async () => {
      log.push('probe');
      throw new Error('the address answered HTTP 200 to a bad signature');
    });

    const outcome = await enableMissedCall(PUBLIC, deps);

    expect(outcome).toMatchObject({ ok: false, reason: 'probe' });
    expect(log).toEqual(['find', 'start', 'probe', 'stop']);
    expect(update).not.toHaveBeenCalled();
    expect(isUp()).toBe(false);
    expect(existsSync(copyPath())).toBe(false);
    expect(readPhoneConfig()).toMatchObject({ missedCall: false });
    expect(readPhoneConfig().publicBaseUrl).toBeUndefined();
  });

  it('puts the number back and stops the receiver when Twilio answers with an error', async () => {
    const log: string[] = [];
    const { deps, update, isUp } = fakes(log);
    update.mockRejectedValueOnce(new TwilioRejectedError('twilio request failed with HTTP 400'));

    expect(await enableMissedCall(PUBLIC, deps)).toMatchObject({ ok: false, reason: 'twilio' });
    expect(isUp()).toBe(false);
    expect(existsSync(copyPath())).toBe(false);
    expect(readPhoneConfig().missedCall).toBe(false);
  });

  it('does not change the switch when the receiver does not start', async () => {
    const log: string[] = [];
    const { deps, start, update } = fakes(log);
    start.mockRejectedValueOnce(new Error('the missed-call receiver did not start'));

    expect(await enableMissedCall(PUBLIC, deps)).toMatchObject({ ok: false, reason: 'receiver' });
    expect(update).not.toHaveBeenCalled();
    expect(readPhoneConfig().missedCall).toBe(false);
  });

  it('refuses an address that is not https, or loopback http, before it reads the number', async () => {
    const log: string[] = [];
    const { deps } = fakes(log);

    expect(await enableMissedCall('http://phone.example.test', deps)).toMatchObject({ ok: false, reason: 'address' });
    expect(await enableMissedCall('https://phone.example.test/?token=1', deps)).toMatchObject({ ok: false, reason: 'address' });
    expect(log).toEqual([]);
  });

  it('accepts loopback http for a receiver tested on this machine, and drops a trailing slash', async () => {
    const log: string[] = [];
    const { deps } = fakes(log);

    expect(await enableMissedCall('http://127.0.0.1:8080/', deps)).toMatchObject({ ok: true });
    expect(readPhoneConfig().publicBaseUrl).toBe('http://127.0.0.1:8080');
  });

  it('refuses while incomingCall is on, and leaves the number, the saved copy and the receiver as they were', async () => {
    writePhoneConfig({ incomingCall: true });
    mkdirSync(phonePaths().runDir, { recursive: true });
    writeFileSync(copyPath(), JSON.stringify({ sid: SID, voiceUrl: OLD_URL, voiceMethod: 'GET' }));
    const copyBefore = readFileSync(copyPath(), 'utf8');
    const log: string[] = [];
    const { deps, find, update, stop, isUp } = fakes(log);
    await deps.receiver.start();
    log.length = 0;

    const outcome = await enableMissedCall(PUBLIC, deps);

    expect(outcome).toMatchObject({ ok: false, reason: 'incoming_call' });
    expect(outcome.hint).toContain('omc phone incoming-call off');
    expect(log).toEqual([]);
    expect(find).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(isUp()).toBe(true);
    expect(readFileSync(copyPath(), 'utf8')).toBe(copyBefore);
    expect(readPhoneConfig()).toMatchObject({ incomingCall: true, missedCall: false });
    expect(readPhoneConfig().publicBaseUrl).toBeUndefined();
  });

  it('refuses when the missed call is already on and its receiver runs', async () => {
    writePhoneConfig({ missedCall: true, publicBaseUrl: PUBLIC });
    const log: string[] = [];
    const { deps } = fakes(log);
    await deps.receiver.start();
    log.length = 0;

    expect(await enableMissedCall(PUBLIC, deps)).toMatchObject({ ok: false, reason: 'already_on' });
    expect(log).toEqual([]);
  });

  it('refuses until the owner number and the account are set', async () => {
    writePhoneConfig({ ownerNumber: undefined });
    const log: string[] = [];
    const { deps } = fakes(log);

    expect(await enableMissedCall(PUBLIC, deps)).toMatchObject({ ok: false, reason: 'not_set' });
    expect(log).toEqual([]);
  });

  it('refuses a number on a SIP trunk before anything starts or changes', async () => {
    const log: string[] = [];
    const { deps, start, update } = fakes(log, { trunkSid: 'TK00000000000000000000000000000001' });

    expect(await enableMissedCall(PUBLIC, deps)).toMatchObject({ ok: false, reason: 'trunk' });
    expect(log).toEqual(['find']);
    expect(start).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(readPhoneConfig()).toMatchObject({ missedCall: false });
    expect(existsSync(copyPath())).toBe(false);
  });

  it('reads the SIP trunk of the number from the Twilio answer', async () => {
    const fetchFn = (async () =>
      new Response(
        JSON.stringify({
          incoming_phone_numbers: [
            { sid: SID, voice_url: OLD_URL, voice_method: 'GET', trunk_sid: 'TK00000000000000000000000000000001', voice_application_sid: '' },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch;

    expect(await twilioNumbers(ACCOUNT, TOKEN, fetchFn).find(FROM)).toMatchObject({
      trunkSid: 'TK00000000000000000000000000000001',
      appManaged: false,
    });
  });

  it('resumes a receiver that does not run, with the settings the number has, and changes nothing in Twilio', async () => {
    writePhoneConfig({ missedCall: true, publicBaseUrl: PUBLIC });
    const log: string[] = [];
    const { deps, find, update, start, probe, isUp } = fakes(log);

    const outcome = await enableMissedCall(PUBLIC, deps);

    expect(outcome).toMatchObject({ ok: true });
    expect(outcome.ok && outcome.hint).toMatch(/started again/);
    expect(start).toHaveBeenCalledTimes(1);
    expect(isUp()).toBe(true);
    expect(find).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(readPhoneConfig()).toMatchObject({ missedCall: true, publicBaseUrl: PUBLIC });
  });

  it('refuses to resume with another public address, and starts nothing', async () => {
    writePhoneConfig({ missedCall: true, publicBaseUrl: PUBLIC });
    const log: string[] = [];
    const { deps, start } = fakes(log);

    expect(await enableMissedCall('https://other.example.test', deps)).toMatchObject({ ok: false, reason: 'address' });
    expect(start).not.toHaveBeenCalled();
  });

  it('says that the voice URL the number had stops receiving calls, and says nothing when it had none', async () => {
    const log: string[] = [];
    const first = fakes(log);
    const outcome = await enableMissedCall(PUBLIC, first.deps);
    expect(outcome.ok && outcome.hint).toMatch(/missed-call off/);
    expect(await disableMissedCall(first.deps)).toMatchObject({ ok: true });

    expect(await enableMissedCall(PUBLIC, fakes(log, { voiceUrl: '' }).deps)).toEqual({ ok: true, hint: '' });
  });

  it('keeps the saved copy when Twilio answers 503, since the change may have applied', async () => {
    const log: string[] = [];
    const { deps, isUp } = fakes(log);
    const unavailable = (async () => new Response('', { status: 503 })) as typeof fetch;
    deps.twilio = { ...deps.twilio, update: twilioNumbers(ACCOUNT, TOKEN, unavailable).update };

    expect(await enableMissedCall(PUBLIC, deps)).toMatchObject({ ok: false, reason: 'twilio' });
    expect(isUp()).toBe(false);
    expect(JSON.parse(readFileSync(copyPath(), 'utf8'))).toEqual({ sid: SID, voiceUrl: OLD_URL, voiceMethod: 'GET' });
    expect(readPhoneConfig().missedCall).toBe(false);
  });

  it('removes the saved copy when Twilio refuses with 400, since the change applied nothing', async () => {
    const log: string[] = [];
    const { deps, isUp } = fakes(log);
    const refusing = (async () => new Response('', { status: 400 })) as typeof fetch;
    deps.twilio = { ...deps.twilio, update: twilioNumbers(ACCOUNT, TOKEN, refusing).update };

    expect(await enableMissedCall(PUBLIC, deps)).toMatchObject({ ok: false, reason: 'twilio' });
    expect(isUp()).toBe(false);
    expect(existsSync(copyPath())).toBe(false);
  });

  it('keeps the saved copy after an error with no answer, refuses the next on, and puts the settings back with off', async () => {
    const log: string[] = [];
    const { deps, update, isUp } = fakes(log);
    update.mockRejectedValueOnce(new Error('the connection was reset'));

    expect(await enableMissedCall(PUBLIC, deps)).toMatchObject({ ok: false, reason: 'twilio' });
    expect(JSON.parse(readFileSync(copyPath(), 'utf8'))).toEqual({ sid: SID, voiceUrl: OLD_URL, voiceMethod: 'GET' });
    expect(isUp()).toBe(false);

    log.length = 0;
    expect(await enableMissedCall(PUBLIC, deps)).toMatchObject({ ok: false, reason: 'copy' });
    expect(log).toEqual([]);
    expect(JSON.parse(readFileSync(copyPath(), 'utf8'))).toEqual({ sid: SID, voiceUrl: OLD_URL, voiceMethod: 'GET' });

    expect(await disableMissedCall(deps)).toMatchObject({ ok: true });
    expect(update).toHaveBeenLastCalledWith(SID, { url: OLD_URL, method: 'GET' });
    expect(existsSync(copyPath())).toBe(false);
  });

  it('never overwrites a saved copy that is there: it refuses, and the copy stays as it was', async () => {
    mkdirSync(phonePaths().runDir, { recursive: true });
    writeFileSync(copyPath(), JSON.stringify({ sid: SID, voiceUrl: 'https://first.example.test/voice', voiceMethod: 'POST' }));
    const before = readFileSync(copyPath(), 'utf8');
    const log: string[] = [];
    const { deps, find, update } = fakes(log);

    expect(await enableMissedCall(PUBLIC, deps)).toMatchObject({ ok: false, reason: 'copy' });
    expect(find).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(readFileSync(copyPath(), 'utf8')).toBe(before);
  });

  it('refuses to turn on over an unreadable saved copy, and changes nothing', async () => {
    mkdirSync(phonePaths().runDir, { recursive: true });
    writeFileSync(copyPath(), 'not a copy');
    const log: string[] = [];
    const { deps, find, update } = fakes(log);

    expect(await enableMissedCall(PUBLIC, deps)).toMatchObject({ ok: false, reason: 'copy' });
    expect(find).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(readPhoneConfig().missedCall).toBe(false);
  });
});

describe('turning off over an unreadable saved copy', () => {
  it('refuses, keeps the receiver and the switch on, and does not change the number', async () => {
    writePhoneConfig({ missedCall: true, publicBaseUrl: PUBLIC });
    mkdirSync(phonePaths().runDir, { recursive: true });
    writeFileSync(copyPath(), 'not a copy');
    const log: string[] = [];
    const { deps, update, stop, isUp } = fakes(log);
    await deps.receiver.start();

    expect(await disableMissedCall(deps)).toMatchObject({ ok: false, reason: 'restore' });
    expect(update).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(isUp()).toBe(true);
    expect(readPhoneConfig().missedCall).toBe(true);
    expect(readFileSync(copyPath(), 'utf8')).toBe('not a copy');
  });
});

describe('disabling the missed call', () => {
  it('puts back the saved settings, stops the receiver and switches off', async () => {
    const log: string[] = [];
    const { deps, update, isUp } = fakes(log);
    await enableMissedCall(PUBLIC, deps);

    expect(await disableMissedCall(deps)).toMatchObject({ ok: true });

    expect(update).toHaveBeenLastCalledWith(SID, { url: OLD_URL, method: 'GET' });
    expect(existsSync(copyPath())).toBe(false);
    expect(isUp()).toBe(false);
    expect(readPhoneConfig()).toMatchObject({ missedCall: false });
    expect(readPhoneConfig().publicBaseUrl).toBeUndefined();
    expect(missedCallStatus({ receiver: deps.receiver })).toEqual({ on: false, receiverRunning: false });
  });

  it('keeps the receiver and the switch on when the number cannot be put back', async () => {
    const log: string[] = [];
    const { deps, update, isUp } = fakes(log);
    await enableMissedCall(PUBLIC, deps);
    update.mockRejectedValueOnce(new Error('twilio request failed with HTTP 500'));

    expect(await disableMissedCall(deps)).toMatchObject({ ok: false, reason: 'restore' });
    expect(isUp()).toBe(true);
    expect(readPhoneConfig().missedCall).toBe(true);
    expect(existsSync(copyPath())).toBe(true);
  });

  it('switches off without a saved copy, and says the number was not changed', async () => {
    writePhoneConfig({ missedCall: true, publicBaseUrl: PUBLIC });
    const log: string[] = [];
    const { deps, update } = fakes(log);

    const outcome = await disableMissedCall(deps);

    expect(outcome).toMatchObject({ ok: true });
    expect(outcome.ok && outcome.hint).toMatch(/not changed/);
    expect(update).not.toHaveBeenCalled();
    expect(readPhoneConfig().missedCall).toBe(false);
  });
});

describe('the receiver', () => {
  const countPath = (): string => join(root, 'count.json');
  let clock: number;

  beforeEach(() => {
    clock = 1_700_000_000_000;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function flush(): Promise<void> {
    await new Promise<void>((done) => setImmediate(done));
  }

  function receiverWith(place: () => Promise<CallResult>, countFile: string = countPath()) {
    return createMissedCallReceiver({
      ownerNumber: OWNER,
      twilioNumber: FROM,
      publicBaseUrl: PUBLIC,
      authToken: TOKEN,
      place,
      countFile,
      now: () => clock,
    });
  }

  /** A request signed with the token, as Twilio sends it for the public address. */
  function signed(params: Record<string, string>) {
    return {
      target: MISSED_CALL_PATH,
      headers: { 'x-twilio-signature': twilioSignature(TOKEN, PUBLIC + MISSED_CALL_PATH, params) },
    } as IngressRequest;
  }

  const ownerCall = (sid: string): Record<string, string> => ({ From: OWNER, To: FROM, CallSid: sid });

  it('answers a bad signature with 403 and places nothing', async () => {
    const place = vi.fn(async (): Promise<CallResult> => ({ ok: true }));
    const receiver = receiverWith(place);

    const result = receiver.answer({ target: MISSED_CALL_PATH, headers: { 'x-twilio-signature': 'not-the-signature' } } as IngressRequest, ownerCall('CA1'));
    await vi.advanceTimersByTimeAsync(MISSED_CALL_DELAY_MS);

    expect(result.status).toBe(403);
    expect(place).not.toHaveBeenCalled();
  });

  it('answers the owner with busy at once, and calls back once, after ten seconds', async () => {
    const place = vi.fn(async (): Promise<CallResult> => ({ ok: true }));
    const receiver = receiverWith(place);

    const result = receiver.answer(signed(ownerCall('CA1')), ownerCall('CA1'));
    expect(result.status).toBe(200);
    expect(result.body).toBe('<?xml version="1.0" encoding="UTF-8"?><Response><Reject reason="busy"/></Response>');

    await vi.advanceTimersByTimeAsync(MISSED_CALL_DELAY_MS - 1);
    expect(place).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(place).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['another number', { From: OTHER, To: FROM, CallSid: 'CA2' }],
    ['a hidden number', { From: 'anonymous', To: FROM, CallSid: 'CA3' }],
    ['an empty caller', { From: '', To: FROM, CallSid: 'CA4' }],
    ['a call to another number', { From: OWNER, To: OTHER, CallSid: 'CA5' }],
  ])('answers %s with busy and places nothing', async (_name, params) => {
    const place = vi.fn(async (): Promise<CallResult> => ({ ok: true }));
    const receiver = receiverWith(place);

    const result = receiver.answer(signed(params), params);
    await vi.advanceTimersByTimeAsync(MISSED_CALL_DELAY_MS);
    await flush();

    expect(result.status).toBe(200);
    expect(place).not.toHaveBeenCalled();
  });

  it('places one callback while another owner call waits, and a repeated CallSid adds nothing', async () => {
    const place = vi.fn(async (): Promise<CallResult> => ({ ok: true }));
    const receiver = receiverWith(place);

    receiver.answer(signed(ownerCall('CA1')), ownerCall('CA1'));
    receiver.answer(signed(ownerCall('CA2')), ownerCall('CA2'));
    receiver.answer(signed(ownerCall('CA1')), ownerCall('CA1'));
    await vi.advanceTimersByTimeAsync(MISSED_CALL_DELAY_MS);
    await flush();

    expect(place).toHaveBeenCalledTimes(1);
  });

  it('refuses the eleventh callback in an hour, also after a restart, and counts again once the hour has passed', async () => {
    const place = vi.fn(async (): Promise<CallResult> => ({ ok: true }));
    let receiver = receiverWith(place);

    for (let i = 0; i < MISSED_CALL_HOUR_LIMIT; i += 1) {
      receiver.answer(signed(ownerCall(`CA${i}`)), ownerCall(`CA${i}`));
      await vi.advanceTimersByTimeAsync(MISSED_CALL_DELAY_MS);
      await flush();
      clock += MISSED_CALL_DELAY_MS;
    }
    expect(place).toHaveBeenCalledTimes(MISSED_CALL_HOUR_LIMIT);

    receiver.answer(signed(ownerCall('CA10')), ownerCall('CA10'));
    await vi.advanceTimersByTimeAsync(MISSED_CALL_DELAY_MS);
    await flush();
    expect(place).toHaveBeenCalledTimes(MISSED_CALL_HOUR_LIMIT);

    receiver.close();
    receiver = receiverWith(place);
    receiver.answer(signed(ownerCall('CA11')), ownerCall('CA11'));
    await vi.advanceTimersByTimeAsync(MISSED_CALL_DELAY_MS);
    await flush();
    expect(place).toHaveBeenCalledTimes(MISSED_CALL_HOUR_LIMIT);

    clock += HOUR_MS;
    receiver.answer(signed(ownerCall('CA12')), ownerCall('CA12'));
    await vi.advanceTimersByTimeAsync(MISSED_CALL_DELAY_MS);
    await flush();
    expect(place).toHaveBeenCalledTimes(MISSED_CALL_HOUR_LIMIT + 1);
  });

  it('refuses every callback when the counter file cannot be read', async () => {
    writeFileSync(countPath(), 'not a counter');
    const place = vi.fn(async (): Promise<CallResult> => ({ ok: true }));
    const receiver = receiverWith(place);

    expect(receiver.answer(signed(ownerCall('CA1')), ownerCall('CA1')).status).toBe(200);
    await vi.advanceTimersByTimeAsync(MISSED_CALL_DELAY_MS);
    await flush();

    expect(place).not.toHaveBeenCalled();
  });

  it('cancels a waiting callback on close', async () => {
    const place = vi.fn(async (): Promise<CallResult> => ({ ok: true }));
    const receiver = receiverWith(place);

    receiver.answer(signed(ownerCall('CA1')), ownerCall('CA1'));
    receiver.close();
    await vi.advanceTimersByTimeAsync(MISSED_CALL_DELAY_MS);

    expect(place).not.toHaveBeenCalled();
  });
});

describe('the receiver over HTTP', () => {
  it('answers on its port: 403 for a bad signature, busy and one callback for the owner', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const place = vi.fn(async (): Promise<CallResult> => ({ ok: true }));
    const config: PhoneConfig = { ...readPhoneConfig(), missedCallPort: 0, publicBaseUrl: PUBLIC, missedCall: true };
    const server = await startMissedCallReceiver({ config, authToken: TOKEN, place, delayMs: 0 });
    try {
      const post = (params: Record<string, string>, signature: string) =>
        fetch(`http://127.0.0.1:${server.port}${MISSED_CALL_PATH}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': signature },
          body: new URLSearchParams(params),
        });
      const owner = { From: OWNER, To: FROM, CallSid: 'CAhttp1' };

      const bad = await post(owner, 'wrong');
      expect(bad.status).toBe(403);

      const good = await post(owner, twilioSignature(TOKEN, PUBLIC + MISSED_CALL_PATH, owner));
      expect(good.status).toBe(200);
      expect(await good.text()).toContain('<Reject reason="busy"/>');
      await vi.waitFor(() => expect(place).toHaveBeenCalledTimes(1));
    } finally {
      await server.close();
    }
  });
});

/** A spawn that writes the receiver's listening line where a real receiver writes it, and returns a child of the given pid. */
function spawnListening(pid: number): typeof spawn {
  return (() => {
    writeFileSync(join(phonePaths().runDir, 'missed-call.log'), 'omc voice serve: listening on 127.0.0.1:8093\n');
    return Object.assign(new EventEmitter(), { pid, unref: () => undefined }) as unknown as ChildProcess;
  }) as unknown as typeof spawn;
}

describe('the receiver process', () => {
  beforeEach(() => {
    vi.mocked(spawn).mockClear();
  });

  it('starts with the token in its environment, and neither the arguments nor any file of the run folder holds it', async () => {
    vi.mocked(spawn).mockImplementationOnce(spawnListening(process.pid));

    await detachedReceiver(TOKEN).start();

    const [, args, options] = vi.mocked(spawn).mock.calls[0] as unknown as [string, string[], SpawnOptions];
    const env = options.env as NodeJS.ProcessEnv;
    expect(env.OMC_TWILIO_AUTH_TOKEN).toBe(TOKEN);
    expect(env.OMC_PHONE).toBe('1');
    expect(args.join(' ')).not.toContain(TOKEN);
    for (const name of readdirSync(phonePaths().runDir)) {
      expect(readFileSync(join(phonePaths().runDir, name), 'utf8')).not.toContain(TOKEN);
    }
  });

  it('starts one receiver when two starts overlap: the second finds the first one running', async () => {
    vi.mocked(spawn).mockImplementation(spawnListening(process.pid));
    const first = detachedReceiver(TOKEN);
    const second = detachedReceiver(TOKEN);

    await Promise.all([first.start(), second.start()]);

    expect(spawn).toHaveBeenCalledTimes(1);
    expect(second.running()).toBe(true);
  });
});

describe('the voice supervisor keeps the receiver', () => {
  /** A receiver whose running state follows its start and its stop. */
  function receiverStub() {
    let up = false;
    const start = vi.fn(async () => {
      up = true;
    });
    const stop = vi.fn(async () => {
      up = false;
    });
    return { running: () => up, start, stop };
  }

  it('starts the receiver with the token when the missed call is on and none runs', async () => {
    writePhoneConfig({ missedCall: true, publicBaseUrl: PUBLIC });
    const receiver = receiverStub();
    const receiverFor = vi.fn((_authToken: string) => receiver);

    await keepMissedCallReceiver({ readConfig: readPhoneConfig, authToken: () => TOKEN, receiver: receiverFor });

    expect(receiverFor).toHaveBeenCalledWith(TOKEN);
    expect(receiver.start).toHaveBeenCalledTimes(1);
    expect(missedCallReason()).toBeNull();
  });

  it('reads no token while the receiver runs', async () => {
    writePhoneConfig({ missedCall: true, publicBaseUrl: PUBLIC });
    const receiver = receiverStub();
    await receiver.start();
    const authToken = vi.fn(() => TOKEN);

    await keepMissedCallReceiver({ readConfig: readPhoneConfig, authToken, receiver: () => receiver });

    expect(authToken).not.toHaveBeenCalled();
    expect(receiver.start).toHaveBeenCalledTimes(1);
  });

  it('starts nothing while the receiver runs, so a later check never starts a second one', async () => {
    writePhoneConfig({ missedCall: true, publicBaseUrl: PUBLIC });
    const receiver = receiverStub();
    const deps = { readConfig: readPhoneConfig, authToken: () => TOKEN, receiver: () => receiver };

    await keepMissedCallReceiver(deps);
    await keepMissedCallReceiver(deps);

    expect(receiver.start).toHaveBeenCalledTimes(1);
  });

  it('starts nothing while the missed call is off, and says why it does not start without a token', async () => {
    const receiver = receiverStub();
    const deps = { readConfig: readPhoneConfig, authToken: () => '', receiver: () => receiver };

    await keepMissedCallReceiver(deps);
    expect(receiver.start).not.toHaveBeenCalled();

    writePhoneConfig({ missedCall: true, publicBaseUrl: PUBLIC });
    await keepMissedCallReceiver(deps);
    expect(receiver.start).not.toHaveBeenCalled();
    expect(missedCallReason()).toMatch(/secrets\.env/);
  });

  it('writes the reason when the receiver does not start, and names no token', async () => {
    writePhoneConfig({ missedCall: true, publicBaseUrl: PUBLIC });
    const receiver = receiverStub();
    receiver.start.mockRejectedValueOnce(new Error('The missed-call receiver did not start; its log is somewhere.'));

    await keepMissedCallReceiver({ readConfig: readPhoneConfig, authToken: () => TOKEN, receiver: () => receiver });

    expect(missedCallReason()).toMatch(/did not start/);
    expect(missedCallReason()).not.toContain(TOKEN);
  });

  it('runs its checks until it is aborted', async () => {
    writePhoneConfig({ missedCall: true, publicBaseUrl: PUBLIC });
    const receiver = receiverStub();
    const done = new AbortController();
    const running = runMissedCallKeeper({ readConfig: readPhoneConfig, authToken: () => TOKEN, receiver: () => receiver }, done.signal, 1);

    await vi.waitFor(() => expect(receiver.start).toHaveBeenCalled());
    done.abort();
    await running;

    expect(receiver.start).toHaveBeenCalledTimes(1);
  });
});

describe('the Twilio Auth Token of the receiver', () => {
  it('is taken from the environment first, then from secrets.env', () => {
    process.env.OMC_TWILIO_AUTH_TOKEN = 'env-token-0000000000000001';
    expect(missedCallAuthToken()).toBe('env-token-0000000000000001');

    delete process.env.OMC_TWILIO_AUTH_TOKEN;
    writeSecrets({ OMC_TWILIO_AUTH_TOKEN: 'file-token-0000000000000001' });
    expect(missedCallAuthToken()).toBe('file-token-0000000000000001');
  });

  it('is empty when no source has it', () => {
    expect(missedCallAuthToken()).toBe('');
  });
});

describe('the probe of the public address', () => {
  /** A fake of the public address: it answers 200 when the signature is the one the token makes, else the given status. */
  function receiverLike(status: number): typeof fetch {
    return (async (url: string | URL | Request, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      const params = Object.fromEntries(new URLSearchParams(init?.body as URLSearchParams));
      const good = headers['X-Twilio-Signature'] === twilioSignature(TOKEN, String(url), params);
      return new Response('', { status: good ? 200 : status });
    }) as typeof fetch;
  }

  it('passes when a good signature gets 200 and a bad one 403', async () => {
    await expect(probeAddress(TOKEN, receiverLike(403))(PUBLIC, FROM)).resolves.toBeUndefined();
  });

  it('fails when the bad signature gets 200', async () => {
    const accepting = (async () => new Response('', { status: 200 })) as typeof fetch;
    await expect(probeAddress(TOKEN, accepting)(PUBLIC, FROM)).rejects.toThrow(/bad signature/);
  });

  it('fails when the good signature gets 403', async () => {
    const refusing = (async () => new Response('', { status: 403 })) as typeof fetch;
    await expect(probeAddress(TOKEN, refusing)(PUBLIC, FROM)).rejects.toThrow(/good signature/);
  });
});

describe('the Twilio number calls', () => {
  it('finds the number with the account authorization, and reads whether an application answers it', async () => {
    const seen: string[] = [];
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push(String(url));
      expect((init?.headers as Record<string, string>).Authorization).toBe(`Basic ${Buffer.from(`${ACCOUNT}:${TOKEN}`).toString('base64')}`);
      return new Response(
        JSON.stringify({ incoming_phone_numbers: [{ sid: SID, voice_url: OLD_URL, voice_method: 'GET', voice_application_sid: '' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    expect(await twilioNumbers(ACCOUNT, TOKEN, fetchFn).find(FROM)).toEqual({
      sid: SID,
      voiceUrl: OLD_URL,
      voiceMethod: 'GET',
      trunkSid: '',
      appManaged: false,
    });
    expect(seen[0]).toContain(`PhoneNumber=${encodeURIComponent(FROM)}`);
  });

  it('reports a number that an application answers', async () => {
    const fetchFn = (async () =>
      new Response(JSON.stringify({ incoming_phone_numbers: [{ sid: SID, voice_url: '', voice_method: '', voice_application_sid: 'AP1' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;

    expect(await twilioNumbers(ACCOUNT, TOKEN, fetchFn).find(FROM)).toMatchObject({ appManaged: true });
  });

  it('rejects a number the account does not have', async () => {
    const fetchFn = (async () =>
      new Response(JSON.stringify({ incoming_phone_numbers: [] }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;

    await expect(twilioNumbers(ACCOUNT, TOKEN, fetchFn).find(FROM)).rejects.toThrow('the number is not in this Twilio account');
  });

  it('calls only a 4xx answer a refusal: a 503 is an error whose change may have applied', async () => {
    const refusing = (async () => new Response('', { status: 400 })) as typeof fetch;
    const unavailable = (async () => new Response('', { status: 503 })) as typeof fetch;
    const target = { url: PUBLIC, method: 'POST' };

    const refused = await twilioNumbers(ACCOUNT, TOKEN, refusing).update(SID, target).catch((caught: unknown) => caught);
    const failed = await twilioNumbers(ACCOUNT, TOKEN, unavailable).update(SID, target).catch((caught: unknown) => caught);

    expect(refused).toBeInstanceOf(TwilioRejectedError);
    expect(failed).toBeInstanceOf(Error);
    expect(failed).not.toBeInstanceOf(TwilioRejectedError);
    expect((failed as Error).message).toBe('twilio request failed with HTTP 503');
  });

  it('sets the voice URL and method of the number, and names no token when a request fails', async () => {
    const bodies: string[] = [];
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      bodies.push(`${String(url)} ${String(init?.body)}`);
      return new Response('', { status: 200 });
    }) as typeof fetch;
    await twilioNumbers(ACCOUNT, TOKEN, fetchFn).update(SID, { url: `${PUBLIC}${MISSED_CALL_PATH}`, method: 'POST' });
    expect(bodies[0]).toContain(`/IncomingPhoneNumbers/${SID}.json`);
    expect(bodies[0]).toContain(`VoiceUrl=${encodeURIComponent(`${PUBLIC}${MISSED_CALL_PATH}`)}`);

    const failing = (async () => new Response('', { status: 401 })) as typeof fetch;
    const error = await twilioNumbers(ACCOUNT, TOKEN, failing).update(SID, { url: PUBLIC, method: 'POST' }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('twilio request failed with HTTP 401');
    expect((error as Error).message).not.toContain(TOKEN);
  });
});
