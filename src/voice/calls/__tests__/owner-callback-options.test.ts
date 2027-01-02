import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CallManager, CallStore, MockProvider } from '../core.js';
import { consultTurn } from '../turn.js';
import { OwnerCallback, type OwnerCallbackTuning } from '../twilio.js';

// Made-up numbers only.
const OWNER = '+48500000001';
const TWILIO = '+48500000000';
const BUSY = '<?xml version="1.0" encoding="UTF-8"?><Response><Reject reason="busy"/></Response>';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe('owner callback options', () => {
  let root: string;
  let clock: number;
  let ids: number;
  let provider: MockProvider;
  let manager: CallManager;
  let counterFile: string;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-owner-options-')));
    clock = 1_000_000_000_000;
    ids = 0;
    counterFile = join(root, 'counter.json');
    provider = new MockProvider('twilio');
    manager = managerOver('calls.jsonl');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  /** A call manager over a calls file in the test directory. A new file is what a restarted process starts with. */
  function managerOver(file: string): CallManager {
    return new CallManager({
      provider,
      store: new CallStore(join(root, file)),
      from: TWILIO,
      defaultPolicy: 'safe-read-only',
      staleCallReaperSeconds: 600,
      consult: (input) => consultTurn(input),
      now: () => clock,
      newId: () => `call-${++ids}`,
    });
  }

  function owner(tuning: OwnerCallbackTuning = {}, target: CallManager = manager): OwnerCallback {
    return new OwnerCallback(target, OWNER, {
      twilioNumber: TWILIO,
      policy: 'safe-read-only',
      mode: 'classic',
      now: () => clock,
      ...tuning,
    });
  }

  /** The owner's phone with the options of the phone path: a 10 s delay, 10 an hour, no gap and no day limit. */
  function phone(): OwnerCallbackTuning {
    return { delayMs: 10_000, hourLimit: 10, gapMs: false, dayLimit: false, counterFile };
  }

  /** The owner calls with this CallSid. Every call gets the busy reject; returns its body. */
  function ring(callback: OwnerCallback, callSid: string): string | undefined {
    return callback.answer({ From: OWNER, To: TWILIO, CallSid: callSid }).body;
  }

  /** Lets the given time pass on the fake timers, then lets the placement finish. */
  async function pass(ms: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(ms);
    await new Promise<void>((done) => setImmediate(done));
  }

  /** Ends every open call, as the owner's phone does once the callback is over. */
  function hangUpAll(): void {
    for (const record of manager.list()) {
      if (record.state !== 'completed' && record.state !== 'failed') manager.setState(record.callId, 'completed');
    }
  }

  /** The accepted callbacks in the counter file. */
  function counted(): unknown[] {
    return (JSON.parse(readFileSync(counterFile, 'utf8')) as { accepted: unknown[] }).accepted;
  }

  describe('without options', () => {
    it('keeps the 3 s delay and places one callback after it', async () => {
      const callback = owner();
      expect(ring(callback, 'CA1')).toBe(BUSY);
      await pass(2_999);
      expect(manager.list()).toHaveLength(0);
      await pass(1);
      expect(manager.list()).toHaveLength(1);
    });

    it('keeps the 60 s gap between two callbacks', async () => {
      const callback = owner();
      ring(callback, 'CA1');
      await pass(3_000);
      hangUpAll();
      clock += 59_000;
      expect(ring(callback, 'CA2')).toBe(BUSY);
      await pass(3_000);
      expect(manager.list()).toHaveLength(1);
      clock += 1_000;
      ring(callback, 'CA3');
      await pass(3_000);
      expect(manager.list()).toHaveLength(2);
    });

    it('keeps 5 callbacks an hour and 20 a day', async () => {
      const callback = owner();
      const start = clock;
      for (let batch = 0; batch < 4; batch += 1) {
        for (let i = 0; i < 5; i += 1) {
          clock = start + batch * 66 * MINUTE + i * MINUTE;
          ring(callback, `CA${batch}-${i}`);
          await pass(3_000);
          hangUpAll();
        }
        // The sixth callback of the same hour is refused by the hour limit.
        clock += MINUTE;
        ring(callback, `CA${batch}-6`);
        await pass(3_000);
      }
      expect(manager.list()).toHaveLength(20);
      // The 21st is refused by the day limit: the 20 callbacks are all within the last day.
      clock = start + 4 * 66 * MINUTE;
      ring(callback, 'CA4-0');
      await pass(3_000);
      expect(manager.list()).toHaveLength(20);
    });
  });

  describe('with the phone options', () => {
    it('skips the 11th callback in an hour, also after a restart with the same counter file', async () => {
      const callback = owner(phone());
      for (let i = 1; i <= 10; i += 1) {
        expect(ring(callback, `CA${i}`)).toBe(BUSY);
        await pass(10_000);
        hangUpAll();
      }
      expect(manager.list()).toHaveLength(10);
      expect(ring(callback, 'CA11')).toBe(BUSY);
      await pass(10_000);
      expect(manager.list()).toHaveLength(10);
      // A restarted process: a new calls file, so none of the earlier call records is there. The counter file still holds the hour.
      const restarted = managerOver('calls-after-restart.jsonl');
      ring(owner(phone(), restarted), 'CA12');
      await pass(10_000);
      expect(restarted.list()).toHaveLength(0);
    });

    it('a repeated CallSid adds nothing to the counter, also after a restart', async () => {
      const callback = owner(phone());
      ring(callback, 'CA-same');
      await pass(10_000);
      hangUpAll();
      expect(ring(callback, 'CA-same')).toBe(BUSY);
      await pass(10_000);
      expect(manager.list()).toHaveLength(1);
      expect(counted()).toHaveLength(1);
      const restarted = managerOver('calls-after-restart.jsonl');
      expect(ring(owner(phone(), restarted), 'CA-same')).toBe(BUSY);
      await pass(10_000);
      expect(restarted.list()).toHaveLength(0);
      expect(counted()).toHaveLength(1);
    });

    it('places the callback once, through place(), after the delay', async () => {
      const callback = owner(phone());
      const place = vi.spyOn(callback as unknown as { place: () => Promise<void> }, 'place');
      ring(callback, 'CA1');
      await pass(9_999);
      expect(place).not.toHaveBeenCalled();
      await pass(1);
      expect(place).toHaveBeenCalledTimes(1);
      expect(manager.list()).toHaveLength(1);
    });

    it('lets the callbacks go on past 20 a day when the day limit is off', async () => {
      const callback = owner(phone());
      const start = clock;
      for (let batch = 0; batch < 3; batch += 1) {
        clock = start + batch * 61 * MINUTE;
        for (let i = 0; i < 10; i += 1) {
          expect(ring(callback, `CA${batch}-${i}`)).toBe(BUSY);
          await pass(10_000);
          hangUpAll();
        }
      }
      expect(manager.list()).toHaveLength(30);
    });

    it.skipIf(process.platform === 'win32')('writes the counter file with mode 0600', async () => {
      const callback = owner(phone());
      ring(callback, 'CA1');
      await pass(10_000);
      expect(statSync(counterFile).mode & 0o777).toBe(0o600);
    });

    it.each([
      ['not JSON', '{not json'],
      ['a wrong shape', '{"accepted":"x"}'],
      ['an entry without a time', '{"accepted":[{"callSid":"CA0"}]}'],
    ])('refuses every callback when the counter file holds %s, with no limit set', async (_name, content) => {
      writeFileSync(counterFile, content);
      const callback = owner({ delayMs: 10_000, hourLimit: 100, gapMs: false, dayLimit: false, counterFile });
      expect(ring(callback, 'CA1')).toBe(BUSY);
      await pass(10_000);
      expect(manager.list()).toHaveLength(0);
      expect(readFileSync(counterFile, 'utf8')).toBe(content);
    });

    it('refuses every callback when the counter file cannot be read', async () => {
      mkdirSync(counterFile);
      const callback = owner({ delayMs: 10_000, hourLimit: 100, gapMs: false, dayLimit: false, counterFile });
      expect(ring(callback, 'CA1')).toBe(BUSY);
      await pass(10_000);
      expect(manager.list()).toHaveLength(0);
    });

    it('rejects a limit that is not a whole number of at least 1', () => {
      expect(() => owner({ hourLimit: 0 })).toThrow(RangeError);
      expect(() => owner({ dayLimit: 1.5 })).toThrow(RangeError);
    });
  });
});
