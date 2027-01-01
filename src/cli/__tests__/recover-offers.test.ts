import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  recoverAutoCommand,
  recoverDismissCommand,
  recoverListCommand,
  recoverResumeCommand,
} from '../commands/recover.js';
import {
  dismissOffers,
  interruptionOf,
  markLaunching,
  type OfferTarget,
  offersPath,
  offersUnreadableMessage,
  readOffers,
  readSessionRecoverRecordStrict,
  type ReservationOwner,
  type ReserveResult,
  reserveOffer,
  settleOffer,
} from '../../features/session-recovery/offers.js';
import type { ProcessLookup } from '../../features/session-recovery/scan.js';
import { recordSessionForRecovery } from '../../../scripts/lib/session-recover.mjs';
import { type Fixture, BOOT, GONE, calls, captured, fixture, roots, savedEnv, sessionRow, startedSessions, useFake } from './recover-offers-fixture.js';

// Lets one test make the existence probe of offers.json fail, as existsSync() does on a transient I/O error, or make its read fail.
const fsControl = vi.hoisted(() => ({
  offersExistsFault: false,
  offersReadFault: null as (Error & { code?: string }) | null,
}));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    existsSync: ((...args: Parameters<typeof actual.existsSync>) => {
      if (fsControl.offersExistsFault && String(args[0]).endsWith('offers.json')) return false;
      return actual.existsSync(...args);
    }) as typeof actual.existsSync,
    readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
      if (fsControl.offersReadFault && String(args[0]).endsWith('offers.json')) throw fsControl.offersReadFault;
      return actual.readFileSync(...args);
    }) as typeof actual.readFileSync,
  };
});

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  process.env.OMC_RECOVER = '';
});

afterEach(() => {
  fsControl.offersExistsFault = false;
  fsControl.offersReadFault = null;
  process.env.PATH = savedEnv.PATH;
  process.env.OMC_FAKE_LOG = savedEnv.OMC_FAKE_LOG;
  process.env.OMC_RECOVER = savedEnv.OMC_RECOVER;
});

// The host process of the sessions: pid 4242 with start 'HOST', gone. Any other pid is a live process of start 'OWNER'.
const OWNER_ALIVE: ProcessLookup = (pid) => (pid === 4242 ? null : { ppid: 1, start: 'OWNER', args: 'node worker.js' });

/** The owner of a reservation the test expects to be taken. */
function ownerOf(result: ReserveResult): ReservationOwner {
  if (result.outcome !== 'reserved') throw new Error(`expected a reservation, got ${result.outcome}`);
  return result.owner;
}

/**
 * This process's own start, read in turn: each entry is the start one read returns, or null for a read that throws (ps fails). The last
 * entry serves every later read. Every other pid is gone.
 */
function ownStarts(reads: Array<string | null>): ProcessLookup {
  let read = 0;
  return (pid) => {
    if (pid !== process.pid) return null;
    const start = reads[Math.min(read, reads.length - 1)] ?? null;
    read += 1;
    if (start === null) throw new Error('ps failed');
    return { ppid: 1, start, args: 'node worker.js' };
  };
}

/** One reservation of the interruption, held by pid 777 with start OWNER (or the given owner), taken at `at`. */
function writeReservation(
  f: Fixture,
  target: OfferTarget,
  at: number,
  owner: { owner_pid: number; owner_start: string } = { owner_pid: 777, owner_start: 'OWNER' },
): void {
  writeFileSync(offersPath(f.globalRoot), JSON.stringify({
    schema_version: 1,
    offers: [{ session_id: target.sessionId, interruption: target.interruption, state: 'reserved', at: new Date(at).toISOString(), ...owner, reason: null }],
  }));
}

function savedOffers(f: Fixture): Array<{ session_id: string; state: string; interruption: string }> {
  return (JSON.parse(readFileSync(offersPath(f.globalRoot), 'utf-8')) as { offers: Array<{ session_id: string; state: string; interruption: string }> }).offers;
}

/**
 * Every host is gone. The first read of this process's own start runs `hook`: `resumeOne` reads it when it reserves a session, which
 * is after the scan has judged all the sessions and before the reservations of the sessions resumed after it.
 */
function afterScan(hook: () => void = () => undefined): { lookup: ProcessLookup; ran: () => boolean } {
  let ran = false;
  const lookup: ProcessLookup = (pid) => {
    if (pid === process.pid && !ran) {
      ran = true;
      hook();
    }
    return null;
  };
  return { lookup, ran: () => ran };
}

describe('omc recover offers', () => {
  it('a dismissed session leaves list and auto, and comes back when its host record changes', async () => {
    const f = fixture();
    sessionRow(f, 'abc');
    useFake(f);
    process.env.OMC_RECOVER = '1';
    const settings = { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE };
    const dismissed = captured();
    expect(await recoverDismissCommand(['abc'], settings, dismissed.out)).toBe(0);
    expect(dismissed.lines).toEqual(['abc: dismissed']);
    const list = captured();
    expect(await recoverListCommand(settings, list.out)).toBe(0);
    expect(list.lines).toEqual(['no interrupted sessions']);
    expect(await recoverAutoCommand(settings, captured().out)).toBe(0);
    expect(calls(f)).toHaveLength(0);

    sessionRow(f, 'abc', { hostPid: 4343 });
    const again = captured();
    expect(await recoverListCommand(settings, again.out)).toBe(0);
    expect(again.lines.join('\n')).toContain('abc  interrupted_turn  boot-changed');
    expect(await recoverAutoCommand(settings, captured().out)).toBe(0);
    expect(calls(f)).toHaveLength(1);
  });

  it('a dismissed record whose machine id cannot be read leaves list, comes back when the record changes, and resume and auto leave it alone', async () => {
    const f = fixture();
    sessionRow(f, 'abc', { machineId: null, machineIdUnreadable: true });
    useFake(f);
    process.env.OMC_RECOVER = '1';
    const settings = { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE };
    const before = captured();
    expect(await recoverListCommand(settings, before.out)).toBe(0);
    expect(before.lines).toEqual([`abc  unknown  host-unreadable  ${f.project}`]);
    const dismissed = captured();
    expect(await recoverDismissCommand(['abc'], settings, dismissed.out)).toBe(0);
    expect(dismissed.lines).toEqual(['abc: dismissed']);
    const list = captured();
    expect(await recoverListCommand(settings, list.out)).toBe(0);
    expect(list.lines).toEqual(['no interrupted sessions']);
    const resumed = captured();
    expect(await recoverResumeCommand(['abc'], settings, resumed.out)).toBe(2);
    expect(resumed.lines).toEqual(['abc: host could not be read; not resumed']);
    expect(await recoverAutoCommand(settings, captured().out)).toBe(0);
    expect(calls(f)).toHaveLength(0);

    // A new boot time is a new record, so a new interruption: the session is listed again.
    sessionRow(f, 'abc', { machineId: null, machineIdUnreadable: true, bootTime: 1001 });
    const again = captured();
    expect(await recoverListCommand(settings, again.out)).toBe(0);
    expect(again.lines).toEqual([`abc  unknown  host-unreadable  ${f.project}`]);
  });

  it('dismiss --all takes an unknown record together with an interrupted one', async () => {
    const f = fixture();
    sessionRow(f, 'abc');
    sessionRow(f, 'unreadable', { machineId: null, machineIdUnreadable: true });
    const settings = { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE };
    const dismissed = captured();
    expect(await recoverDismissCommand([], { ...settings, all: true }, dismissed.out)).toBe(0);
    expect(dismissed.lines.sort()).toEqual(['abc: dismissed', 'unreadable: dismissed']);
    const list = captured();
    expect(await recoverListCommand(settings, list.out)).toBe(0);
    expect(list.lines).toEqual(['no interrupted sessions']);
  });

  it('resume with the id given still resumes a dismissed session', async () => {
    const f = fixture();
    sessionRow(f, 'abc');
    useFake(f);
    const settings = { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE };
    await recoverDismissCommand(['abc'], settings, captured().out);
    expect(await recoverResumeCommand(['abc'], settings, captured().out)).toBe(0);
    expect(calls(f)).toHaveLength(1);
  });

  it('two resumes of one interruption start one tmux session; the second is refused while the first holds it', async () => {
    const f = fixture();
    sessionRow(f, 'abc');
    useFake(f);
    const settings = { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE };
    expect(await recoverResumeCommand(['abc'], settings, captured().out)).toBe(0);
    const second = captured();
    expect(await recoverResumeCommand(['abc'], settings, second.out)).toBe(2);
    expect(second.lines).toEqual(['abc: already resumed; not resumed again until its record changes or ten minutes pass']);
    expect(calls(f)).toHaveLength(1);
    // The resume ended and its record has not changed yet: dismiss says so, and leaves the offer as it is.
    const dismiss = captured();
    expect(await recoverDismissCommand(['abc'], settings, dismiss.out)).toBe(2);
    expect(dismiss.lines).toEqual(['abc: already resumed; not dismissed until its record changes or ten minutes pass']);
    expect(savedOffers(f)).toMatchObject([{ session_id: 'abc', state: 'reserved', owner_pid: null }]);
  });

  it('a session id that starts with a dash is read from the record the hook writes', () => {
    const f = fixture();
    sessionRow(f, '-abc');
    expect(readSessionRecoverRecordStrict(f.omcRoot, '-abc')).toMatchObject({ hostPid: 4242 });
  });

  it('a live reservation holds the resume, a reservation older than ten minutes does not', async () => {
    const f = fixture();
    sessionRow(f, 'abc');
    useFake(f);
    const interruption = interruptionOf(f.omcRoot, 'abc');
    const reservation = (at: number): string => JSON.stringify({
      schema_version: 1,
      offers: [{ session_id: 'abc', interruption, state: 'reserved', at: new Date(at).toISOString(), owner_pid: 777, owner_start: 'OWNER', reason: null }],
    });
    const settings = { globalRoot: f.globalRoot, bootTime: BOOT };
    writeFileSync(offersPath(f.globalRoot), reservation(Date.now()));
    const held = captured();
    expect(await recoverResumeCommand(['abc'], { ...settings, processInfo: OWNER_ALIVE }, held.out)).toBe(2);
    expect(held.lines).toEqual(['abc: another process is resuming it; not resumed']);
    expect(calls(f)).toHaveLength(0);

    // The owner is gone before tmux started: the reservation is free at once.
    expect(await recoverResumeCommand(['abc'], { ...settings, processInfo: GONE }, captured().out)).toBe(0);
    expect(calls(f)).toHaveLength(1);

    writeFileSync(offersPath(f.globalRoot), reservation(Date.now() - 11 * 60_000));
    expect(await recoverResumeCommand(['abc'], { ...settings, processInfo: OWNER_ALIVE }, captured().out)).toBe(0);
    expect(calls(f)).toHaveLength(2);
  });

  it('a failed tmux start is recorded as failed with its reason, and auto does not try it again', async () => {
    const f = fixture();
    sessionRow(f, 'abc');
    useFake(f, f.failBin);
    process.env.OMC_RECOVER = '1';
    const settings = { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE };
    const first = captured();
    expect(await recoverAutoCommand(settings, first.out)).toBe(1);
    expect(first.lines.join('\n')).toContain('tmux did not start the session');
    const saved = JSON.parse(readFileSync(offersPath(f.globalRoot), 'utf-8')) as { offers: Array<{ session_id: string; state: string; reason: string }> };
    expect(saved.offers).toMatchObject([{ session_id: 'abc', state: 'failed' }]);
    expect(saved.offers[0].reason).toContain('tmux did not start the session');
    const list = captured();
    expect(await recoverListCommand(settings, list.out)).toBe(0);
    expect(list.lines.join('\n')).toContain('failed: tmux did not start the session');
    expect(calls(f)).toHaveLength(1);
    expect(await recoverAutoCommand(settings, captured().out)).toBe(0);
    expect(calls(f)).toHaveLength(1);
  });

  it.each([
    ['fails to read at the reservation', [null, 'SELF']],
    ['fails to read at the settle', ['SELF', null]],
    ['reads a second later at the settle', ['SELF', 'SELF 06:56:02']],
  ])('a failed tmux start is recorded as failed with its reason when the process start %s, and auto does not resume it', async (_label, reads) => {
    const f = fixture();
    sessionRow(f, 'abc');
    useFake(f, f.failBin);
    process.env.OMC_RECOVER = '1';
    const settings = { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: ownStarts(reads) };
    const first = captured();
    expect(await recoverAutoCommand(settings, first.out)).toBe(1);
    expect(first.lines.join('\n')).toContain('tmux did not start the session');
    const saved = JSON.parse(readFileSync(offersPath(f.globalRoot), 'utf-8')) as { offers: Array<{ session_id: string; state: string; reason: string }> };
    expect(saved.offers).toMatchObject([{ session_id: 'abc', state: 'failed' }]);
    expect(saved.offers[0].reason).toContain('tmux did not start the session');
    expect(await recoverAutoCommand(settings, captured().out)).toBe(0);
    expect(calls(f)).toHaveLength(1);
  });

  it('an unreadable offers file: list still works, auto and resume exit 1 and launch nothing', async () => {
    const f = fixture();
    sessionRow(f, 'abc');
    useFake(f);
    process.env.OMC_RECOVER = '1';
    writeFileSync(offersPath(f.globalRoot), '{ not json');
    const settings = { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE };
    const list = captured();
    expect(await recoverListCommand(settings, list.out)).toBe(0);
    expect(list.lines[0]).toContain('dismissed and failed offers are not applied');
    expect(list.lines.join('\n')).toContain('abc  interrupted_turn');
    expect(await recoverAutoCommand(settings, captured().out)).toBe(1);
    expect(await recoverResumeCommand(['abc'], settings, captured().out)).toBe(1);
    expect(calls(f)).toHaveLength(0);
  });

  it('a failed existence probe does not report an existing offers file as empty and discard its reservation', () => {
    const f = fixture();
    sessionRow(f, 'abc');
    const target = { sessionId: 'abc', interruption: interruptionOf(f.omcRoot, 'abc') };
    const now = Date.now();
    writeReservation(f, target, now);
    fsControl.offersExistsFault = true;
    expect(reserveOffer(f.globalRoot, f.omcRoot, target, OWNER_ALIVE, now).outcome).toBe('held');
    expect(savedOffers(f)).toMatchObject([{ session_id: 'abc', state: 'reserved' }]);
  });

  it('an offers file whose read fails with EIO is unreadable, not empty, and refuses a write', () => {
    const f = fixture();
    sessionRow(f, 'abc');
    const target = { sessionId: 'abc', interruption: interruptionOf(f.omcRoot, 'abc') };
    const now = Date.now();
    writeReservation(f, target, now);
    const text = readFileSync(offersPath(f.globalRoot), 'utf-8');
    fsControl.offersReadFault = Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
    expect(readOffers(f.globalRoot)).toEqual({ ok: false });
    expect(() => reserveOffer(f.globalRoot, f.omcRoot, target, OWNER_ALIVE, now)).toThrow(offersUnreadableMessage(f.globalRoot));
    fsControl.offersReadFault = null;
    expect(readFileSync(offersPath(f.globalRoot), 'utf-8')).toBe(text);
  });

  it('an offers file with an unreadable date refuses dismiss and auto, and is left byte for byte', async () => {
    const f = fixture();
    sessionRow(f, 'abc');
    useFake(f);
    process.env.OMC_RECOVER = '1';
    // The offer is of another session, which is not interrupted now, so `abc` is the one dismiss and auto would act on.
    const text = JSON.stringify({
      schema_version: 1,
      offers: [{ session_id: 'stale', interruption: 'stale-interruption', state: 'dismissed', at: 'not a date', owner_pid: null, owner_start: null, reason: null }],
    });
    writeFileSync(offersPath(f.globalRoot), text);
    const settings = { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE };
    const dismiss = captured();
    expect(await recoverDismissCommand(['abc'], settings, dismiss.out)).toBe(1);
    expect(dismiss.lines).toEqual([offersUnreadableMessage(f.globalRoot)]);
    expect(readFileSync(offersPath(f.globalRoot), 'utf-8')).toBe(text);
    expect(await recoverAutoCommand(settings, captured().out)).toBe(1);
    expect(calls(f)).toHaveLength(0);
    expect(readFileSync(offersPath(f.globalRoot), 'utf-8')).toBe(text);
  });

  it('an offer older than 30 days is dropped by the next write; one a minute younger than that stays', () => {
    const f = fixture();
    sessionRow(f, 'abc');
    const now = Date.now();
    const day = 24 * 60 * 60_000;
    const dismissed = (sessionId: string, at: number) => ({
      session_id: sessionId,
      interruption: `${sessionId}-interruption`,
      state: 'dismissed',
      at: new Date(at).toISOString(),
      owner_pid: null,
      owner_start: null,
      reason: null,
    });
    writeFileSync(offersPath(f.globalRoot), JSON.stringify({
      schema_version: 1,
      offers: [dismissed('past', now - 30 * day - 60_000), dismissed('edge', now - 30 * day + 60_000)],
    }));
    const target = { sessionId: 'abc', interruption: interruptionOf(f.omcRoot, 'abc'), omcRoot: f.omcRoot };
    expect(dismissOffers(f.globalRoot, [target], GONE, now)).toEqual({ held: [], started: [], changed: [] });
    expect(savedOffers(f).map((offer) => offer.session_id).sort()).toEqual(['abc', 'edge']);
  });

  it('fields this code does not know are kept on the offers file and on an offer that a write replaces', () => {
    const f = fixture();
    sessionRow(f, 'abc');
    const now = new Date().toISOString();
    const interruption = interruptionOf(f.omcRoot, 'abc');
    writeFileSync(offersPath(f.globalRoot), JSON.stringify({
      schema_version: 1,
      written_by: 'a later version',
      offers: [
        { session_id: 'abc', interruption, state: 'failed', at: now, owner_pid: null, owner_start: null, reason: 'earlier', note: 'kept' },
        { session_id: 'other', interruption: 'other-interruption', state: 'dismissed', at: now, owner_pid: null, owner_start: null, reason: null, note: 'kept too' },
      ],
    }));
    expect(dismissOffers(f.globalRoot, [{ sessionId: 'abc', interruption, omcRoot: f.omcRoot }], GONE, Date.now())).toEqual({ held: [], started: [], changed: [] });
    const saved = JSON.parse(readFileSync(offersPath(f.globalRoot), 'utf-8')) as Record<string, unknown>;
    expect(saved).toMatchObject({ written_by: 'a later version' });
    expect(saved.offers).toEqual([
      expect.objectContaining({ session_id: 'other', state: 'dismissed', note: 'kept too' }),
      expect.objectContaining({ session_id: 'abc', state: 'dismissed', reason: null, note: 'kept' }),
    ]);
  });

  it('dismiss refuses an id that is not an interrupted session', async () => {
    const f = fixture();
    const io = captured();
    expect(await recoverDismissCommand(['nope'], { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE }, io.out)).toBe(2);
    expect(io.lines).toEqual(['nope: not an interrupted session']);
    expect(existsSync(offersPath(f.globalRoot))).toBe(false);
  });

  it('reserve, dismiss, reserve: the live reservation is left as it is and holds the second reserve', () => {
    const f = fixture();
    sessionRow(f, 'abc');
    const target = { sessionId: 'abc', interruption: interruptionOf(f.omcRoot, 'abc') };
    const now = Date.now();
    expect(reserveOffer(f.globalRoot, f.omcRoot, target, OWNER_ALIVE, now).outcome).toBe('reserved');
    expect(dismissOffers(f.globalRoot, [{ ...target, omcRoot: f.omcRoot }], OWNER_ALIVE, now)).toEqual({ held: ['abc'], started: [], changed: [] });
    expect(savedOffers(f)).toMatchObject([{ session_id: 'abc', state: 'reserved' }]);
    expect(reserveOffer(f.globalRoot, f.omcRoot, target, OWNER_ALIVE, now).outcome).toBe('held');
  });

  it('a reservation holds after its owner died while tmux started the session, until it expires', () => {
    const f = fixture();
    sessionRow(f, 'abc');
    const target: OfferTarget = { sessionId: 'abc', interruption: interruptionOf(f.omcRoot, 'abc') };
    const now = Date.now();
    const reserve = (at: number) => reserveOffer(f.globalRoot, f.omcRoot, target, GONE, at);

    const first = ownerOf(reserve(now));
    // Its owner is gone before the launch: free at once.
    const second = ownerOf(reserve(now));
    expect(second).toEqual(first);
    expect(markLaunching(f.globalRoot, f.omcRoot, target, { pid: 777, start: 'OTHER' }, now)).toBe('held');
    expect(reserve(now).outcome).toBe('reserved');

    expect(markLaunching(f.globalRoot, f.omcRoot, target, second, now)).toBe('marked');
    expect(reserve(now + 1).outcome).toBe('held');
    expect(dismissOffers(f.globalRoot, [{ ...target, omcRoot: f.omcRoot }], GONE, now + 1).held).toEqual(['abc']);
    expect(reserve(now + 10 * 60_000).outcome).toBe('reserved');
  });

  it('a failed launch ends the reservation marked as launching', () => {
    const f = fixture();
    sessionRow(f, 'abc');
    const target: OfferTarget = { sessionId: 'abc', interruption: interruptionOf(f.omcRoot, 'abc') };
    const now = Date.now();
    const mine = ownerOf(reserveOffer(f.globalRoot, f.omcRoot, target, GONE, now));
    expect(markLaunching(f.globalRoot, f.omcRoot, target, mine, now)).toBe('marked');
    settleOffer(f.globalRoot, target, mine, 'tmux failed', now);
    const [saved] = (JSON.parse(readFileSync(offersPath(f.globalRoot), 'utf8')) as { offers: Array<Record<string, unknown>> }).offers;
    expect(saved).toMatchObject({ state: 'failed', owner_pid: null, reason: 'tmux failed' });
    expect(saved).not.toHaveProperty('launching');
  });

  it('resume marks the reservation as launching before tmux runs', async () => {
    const f = fixture();
    sessionRow(f, 'abc');
    const bin = join(f.globalRoot, 'launch-bin');
    const copy = join(f.globalRoot, 'offers-at-launch.json');
    mkdirSync(bin, { recursive: true });
    for (const [name, body] of [
      ['claude', 'exit 0'],
      ['tmux', `case " $* " in *" new-session "*) cp '${offersPath(f.globalRoot)}' '${copy}';; esac; exit 0`],
    ]) {
      writeFileSync(join(bin, name!), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, name!), 0o755);
    }
    useFake(f, bin);
    expect(await recoverResumeCommand(['abc'], { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE }, captured().out)).toBe(0);
    expect(JSON.parse(readFileSync(copy, 'utf8'))).toMatchObject({
      offers: [{ session_id: 'abc', state: 'reserved', owner_pid: process.pid, launching: true }],
    });
  });

  it('reserveOffer reports a record that no longer names the interruption as changed, and writes nothing', () => {
    const f = fixture();
    sessionRow(f, 'abc');
    const target = { sessionId: 'abc', interruption: interruptionOf(f.omcRoot, 'abc') };
    sessionRow(f, 'abc', { hostPid: 4343, hostStart: 'OTHER' });
    expect(reserveOffer(f.globalRoot, f.omcRoot, target, GONE, Date.now()).outcome).toBe('changed');
    expect(existsSync(offersPath(f.globalRoot))).toBe(false);
  });

  it('settleOffer ends the reservation this process owns', () => {
    const f = fixture();
    sessionRow(f, 'abc');
    const now = Date.now();
    const target = { sessionId: 'abc', interruption: interruptionOf(f.omcRoot, 'abc') };
    const mine = ownerOf(reserveOffer(f.globalRoot, f.omcRoot, target, OWNER_ALIVE, now));
    expect(mine).toEqual({ pid: process.pid, start: 'OWNER' });
    settleOffer(f.globalRoot, target, mine, 'failed later', now);
    expect(savedOffers(f)).toMatchObject([{ session_id: 'abc', interruption: target.interruption, state: 'failed', reason: 'failed later' }]);
    const saved = JSON.parse(readFileSync(offersPath(f.globalRoot), 'utf-8')) as { offers: Array<Record<string, unknown>> };
    expect(saved.offers[0]).toMatchObject({ owner_pid: null, owner_start: null });
  });

  it('settleOffer leaves a newer interruption offer untouched when the record changed before it settles', () => {
    const f = fixture();
    sessionRow(f, 'abc');
    const now = Date.now();
    const scanned = { sessionId: 'abc', interruption: interruptionOf(f.omcRoot, 'abc') };
    const mine = ownerOf(reserveOffer(f.globalRoot, f.omcRoot, scanned, GONE, now));
    sessionRow(f, 'abc', { hostPid: 4343, hostStart: 'OTHER' });
    const newer = { sessionId: 'abc', interruption: interruptionOf(f.omcRoot, 'abc') };
    writeReservation(f, newer, now);
    settleOffer(f.globalRoot, scanned, mine, null, now);
    expect(savedOffers(f)).toMatchObject([{
      session_id: 'abc',
      interruption: newer.interruption,
      state: 'reserved',
      owner_pid: 777,
      owner_start: 'OWNER',
    }]);
  });

  it.each([
    ['another process', { owner_pid: 777, owner_start: 'OWNER' }],
    ['a reused pid', { owner_pid: process.pid, owner_start: 'OTHER' }],
  ])('settleOffer leaves a reservation of the same interruption owned by %s untouched', (_label, owner) => {
    const f = fixture();
    sessionRow(f, 'abc');
    const now = Date.now();
    const target = { sessionId: 'abc', interruption: interruptionOf(f.omcRoot, 'abc') };
    const mine = ownerOf(reserveOffer(f.globalRoot, f.omcRoot, target, OWNER_ALIVE, now));
    writeReservation(f, target, now, owner);
    settleOffer(f.globalRoot, target, mine, 'failed later', now);
    expect(savedOffers(f)).toMatchObject([{
      session_id: 'abc',
      interruption: target.interruption,
      state: 'reserved',
      ...owner,
      reason: null,
    }]);
  });

  const CHANGED_RECORDS: Array<[string, Record<string, unknown>]> = [
    ['moved to another host', { hostPid: 4343, hostStart: 'OTHER' }],
    ['cleared of its host', { hostPid: null, hostStart: null, hostUnreadable: false, machineId: null, hostname: null, pidNamespace: null }],
  ];

  it.each(CHANGED_RECORDS)('a session whose record was %s after the scan is not resumed: no tmux, exit 2, no reservation', async (_label, record) => {
    const f = fixture();
    sessionRow(f, 'first');
    sessionRow(f, 'second');
    useFake(f);
    // The record of `second` changes after the scan has judged it and before its reservation; `first` is reserved in between.
    const window = afterScan(() => sessionRow(f, 'second', record));
    const io = captured();
    expect(await recoverResumeCommand(['first', 'second'], { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: window.lookup }, io.out)).toBe(2);
    expect(window.ran()).toBe(true);
    expect(io.lines.filter((line) => line.startsWith('second:'))).toEqual(['second: session record changed after the scan; not resumed']);
    expect(startedSessions(f)).toEqual(['omc-recover-first']);
    expect(savedOffers(f).map((offer) => offer.session_id)).toEqual(['first']);
  });

  it.each(CHANGED_RECORDS)('a session whose record was %s after its reservation is not resumed: no tmux, exit 2, no reservation left', async (_label, record) => {
    const f = fixture();
    sessionRow(f, 'abc');
    useFake(f);
    // The reservation reads the start of this process after it has compared the record, so the record changes right after that check.
    let changed = false;
    const lookup: ProcessLookup = (pid) => {
      if (pid !== process.pid) return null;
      changed = true;
      sessionRow(f, 'abc', record);
      return { ppid: 1, start: 'MINE', args: 'omc' };
    };
    const io = captured();
    expect(await recoverResumeCommand(['abc'], { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: lookup }, io.out)).toBe(2);
    expect(changed).toBe(true);
    expect(io.lines.at(-1)).toBe('abc: session record changed after the scan; not resumed');
    expect(startedSessions(f)).toEqual([]);
    expect(savedOffers(f)).toEqual([]);
  });

  it('a record with an unreadable host after a restart, cleared after the scan, is not resumed again: no tmux, exit 2', async () => {
    const f = fixture();
    sessionRow(f, 'first');
    sessionRow(f, 'second', { hostPid: null, hostStart: null, hostUnreadable: true });
    useFake(f);
    // Cleared the way forgetHostOfRecord clears it: the host is not unreadable any more, the boot time stays as it was.
    const window = afterScan(() => sessionRow(f, 'second', {
      hostPid: null,
      hostStart: null,
      hostUnreadable: false,
      machineId: null,
      hostname: null,
      pidNamespace: null,
    }));
    const io = captured();
    expect(await recoverResumeCommand(['first', 'second'], { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: window.lookup }, io.out)).toBe(2);
    expect(window.ran()).toBe(true);
    expect(io.lines.filter((line) => line.startsWith('second:'))).toEqual(['second: session record changed after the scan; not resumed']);
    expect(startedSessions(f)).toEqual(['omc-recover-first']);
    expect(savedOffers(f).map((offer) => offer.session_id)).toEqual(['first']);
  });

  it('control: a record that did not change after the scan resumes both sessions as before', async () => {
    const f = fixture();
    sessionRow(f, 'first');
    sessionRow(f, 'second');
    useFake(f);
    const window = afterScan();
    const io = captured();
    expect(await recoverResumeCommand(['first', 'second'], { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: window.lookup }, io.out)).toBe(0);
    expect(window.ran()).toBe(true);
    expect(io.lines.filter((line) => line.includes('changed'))).toEqual([]);
    expect(startedSessions(f)).toEqual(['omc-recover-first', 'omc-recover-second']);
  });

  it('list --json prints the listed fields only, without the interruption', async () => {
    const f = fixture();
    sessionRow(f, 'abc');
    const io = captured();
    expect(await recoverListCommand({ globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE, json: true }, io.out)).toBe(0);
    const listed = JSON.parse(io.lines.join('\n')) as Array<Record<string, unknown>>;
    expect(listed).toHaveLength(1);
    expect(listed[0]).not.toHaveProperty('interruption');
    expect(Object.keys(listed[0]).sort()).toEqual([
      'configDir', 'cwd', 'kind', 'omcRoot', 'permissionMode', 'pluginRoot', 'projectRoot', 'reason', 'sessionId', 'transcriptPath',
    ]);
  });

  it('dismiss of a record that changed after the scan leaves the newer offer untouched', async () => {
    const f = fixture();
    sessionRow(f, 'held');
    sessionRow(f, 'second');
    const held = { sessionId: 'held', interruption: interruptionOf(f.omcRoot, 'held') };
    writeReservation(f, held, Date.now());
    const scanned = interruptionOf(f.omcRoot, 'second');
    // The scan reads the record of `second` and then its host (pid 4242, the second read of that pid; `held` is read first). The record
    // changes right after that read and another process reserves the new interruption before the dismissal runs.
    let hostReads = 0;
    let moved = false;
    let newer = '';
    const lookup: ProcessLookup = (pid) => {
      if (pid === 4242) {
        hostReads += 1;
        if (hostReads === 2) {
          moved = true;
          sessionRow(f, 'second', { hostPid: 4343, hostStart: 'OTHER' });
          newer = interruptionOf(f.omcRoot, 'second');
          writeFileSync(offersPath(f.globalRoot), JSON.stringify({
            schema_version: 1,
            offers: [
              { session_id: 'held', interruption: held.interruption, state: 'reserved', at: new Date().toISOString(), owner_pid: 777, owner_start: 'OWNER', reason: null },
              { session_id: 'second', interruption: newer, state: 'reserved', at: new Date().toISOString(), owner_pid: 777, owner_start: 'OWNER', reason: null },
            ],
          }));
        }
        return null;
      }
      if (pid !== 777) return null;
      return { ppid: 1, start: 'OWNER', args: 'node worker.js' };
    };
    const dismiss = captured();
    expect(await recoverDismissCommand(['held', 'second'], { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: lookup }, dismiss.out)).toBe(2);
    expect(moved).toBe(true);
    expect(newer).not.toBe(scanned);
    expect(dismiss.lines).toEqual([
      'held: another process is resuming it; not dismissed',
      'second: session record changed after the scan; not dismissed',
    ]);
    expect(savedOffers(f).map((offer) => [offer.session_id, offer.state]).sort()).toEqual([['held', 'reserved'], ['second', 'reserved']]);
    expect(savedOffers(f).find((offer) => offer.session_id === 'second')?.interruption).toBe(newer);
    const list = captured();
    expect(await recoverListCommand({ globalRoot: f.globalRoot, bootTime: BOOT, processInfo: lookup }, list.out)).toBe(0);
    expect(list.lines.join('\n')).toContain('second  interrupted_turn  boot-changed');
  });

  it.each(['reserved', 'dismissed'] as const)(
    'dismissOffers leaves a %s offer of the new interruption untouched when the record changed after the scan',
    (state) => {
      const f = fixture();
      sessionRow(f, 'abc');
      const scanned = { sessionId: 'abc', interruption: interruptionOf(f.omcRoot, 'abc'), omcRoot: f.omcRoot };
      sessionRow(f, 'abc', { hostPid: 4343, hostStart: 'OTHER' });
      const newer = interruptionOf(f.omcRoot, 'abc');
      const offer = {
        session_id: 'abc',
        interruption: newer,
        state,
        at: new Date().toISOString(),
        owner_pid: state === 'reserved' ? 777 : null,
        owner_start: state === 'reserved' ? 'OWNER' : null,
        reason: null,
      };
      writeFileSync(offersPath(f.globalRoot), JSON.stringify({ schema_version: 1, offers: [offer] }));
      expect(dismissOffers(f.globalRoot, [scanned], OWNER_ALIVE, Date.now())).toEqual({ held: [], started: [], changed: ['abc'] });
      expect(savedOffers(f)).toEqual([offer]);
    },
  );

  it('dismiss --all with one held and one free session: the held one is kept (exit 2), the free one is dismissed', async () => {
    const f = fixture();
    sessionRow(f, 'held');
    sessionRow(f, 'free');
    const settings = { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: OWNER_ALIVE };
    expect(reserveOffer(f.globalRoot, f.omcRoot, { sessionId: 'held', interruption: interruptionOf(f.omcRoot, 'held') }, OWNER_ALIVE, Date.now()).outcome).toBe('reserved');
    const io = captured();
    expect(await recoverDismissCommand([], { ...settings, all: true }, io.out)).toBe(2);
    expect(io.lines.sort()).toEqual(['free: dismissed', 'held: another process is resuming it; not dismissed']);
    expect(savedOffers(f).map((offer) => [offer.session_id, offer.state]).sort()).toEqual([['free', 'dismissed'], ['held', 'reserved']]);
    const list = captured();
    expect(await recoverListCommand(settings, list.out)).toBe(0);
    expect(list.lines).toEqual(['held  interrupted_turn  boot-changed  ' + f.project]);
  });

  it('a reservation whose owner is gone does not hold: dismiss takes the interruption', () => {
    const f = fixture();
    sessionRow(f, 'abc');
    const target = { sessionId: 'abc', interruption: interruptionOf(f.omcRoot, 'abc') };
    writeReservation(f, target, Date.now());
    expect(dismissOffers(f.globalRoot, [{ ...target, omcRoot: f.omcRoot }], GONE, Date.now())).toEqual({ held: [], started: [], changed: [] });
    expect(savedOffers(f)).toMatchObject([{ session_id: 'abc', state: 'dismissed' }]);
  });

  it('a reservation older than ten minutes does not hold: dismiss takes the interruption', () => {
    const f = fixture();
    sessionRow(f, 'abc');
    const target = { sessionId: 'abc', interruption: interruptionOf(f.omcRoot, 'abc') };
    writeReservation(f, target, Date.now() - 11 * 60_000);
    expect(dismissOffers(f.globalRoot, [{ ...target, omcRoot: f.omcRoot }], OWNER_ALIVE, Date.now())).toEqual({ held: [], started: [], changed: [] });
    expect(savedOffers(f)).toMatchObject([{ session_id: 'abc', state: 'dismissed' }]);
  });

  it.each(['OMC_TEAM_WORKER', 'OMX_TEAM_WORKER'])('a team worker (%s) writes no recovery record, while an ordinary session with the same switch does', (marker) => {
    const f = fixture();
    const base = { omcRoot: f.omcRoot, directory: f.project, data: {}, lookup: GONE };
    recordSessionForRecovery({ ...base, sessionId: 'worker', env: { OMC_RECOVER: '1', OMC_STATE_DIR: f.globalRoot, [marker]: 'team/worker-1' } });
    expect(existsSync(join(f.omcRoot, 'state', 'sessions', 'worker', 'recover.json'))).toBe(false);
    recordSessionForRecovery({ ...base, sessionId: 'lead', env: { OMC_RECOVER: '1', OMC_STATE_DIR: f.globalRoot } });
    expect(existsSync(join(f.omcRoot, 'state', 'sessions', 'lead', 'recover.json'))).toBe(true);
  });

  it.each(['OMC_TEAM_WORKER', 'OMX_TEAM_WORKER'])('a team worker (%s) starting an existing session id clears its old host so the live worker is not listed', async (marker) => {
    const f = fixture();
    sessionRow(f, 'worker');
    const base = { omcRoot: f.omcRoot, directory: f.project, data: {}, lookup: GONE };
    recordSessionForRecovery({ ...base, sessionId: 'worker', env: { OMC_RECOVER: '1', OMC_STATE_DIR: f.globalRoot, [marker]: 'team/worker-1' } });
    const record = JSON.parse(readFileSync(join(f.omcRoot, 'state', 'sessions', 'worker', 'recover.json'), 'utf-8')) as Record<string, unknown>;
    expect(record).toMatchObject({
      cwd: f.project,
      hostPid: null,
      hostStart: null,
      hostUnreadable: false,
      machineId: null,
      hostname: null,
      pidNamespace: null,
    });
    const list = captured();
    expect(await recoverListCommand({ globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE }, list.out)).toBe(0);
    expect(list.lines).toEqual(['no interrupted sessions']);
  });

  it.each(['dismissed', 'failed'] as const)('auto rechecks a %s offer under the reservation lock and starts nothing', async (state) => {
    const f = fixture();
    sessionRow(f, 'abc');
    useFake(f);
    process.env.OMC_RECOVER = '1';
    const target = { sessionId: 'abc', interruption: interruptionOf(f.omcRoot, 'abc') };
    let settled = false;
    const lookup: ProcessLookup = () => {
      if (!settled) {
        settled = true;
        const now = Date.now();
        if (state === 'dismissed') {
          dismissOffers(f.globalRoot, [{ ...target, omcRoot: f.omcRoot }], GONE, now);
        } else {
          const mine = ownerOf(reserveOffer(f.globalRoot, f.omcRoot, target, GONE, now));
          settleOffer(f.globalRoot, target, mine, 'failed earlier', now);
        }
      }
      return null;
    };
    const io = captured();
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: BOOT, processInfo: lookup }, io.out)).toBe(0);
    expect(calls(f)).toHaveLength(0);
    const saved = JSON.parse(readFileSync(offersPath(f.globalRoot), 'utf-8')) as {
      offers: Array<{ session_id: string; interruption: string; state: string; reason: string | null }>;
    };
    expect(saved.offers).toMatchObject([{
      session_id: 'abc',
      interruption: target.interruption,
      state,
      ...(state === 'failed' ? { reason: 'failed earlier' } : {}),
    }]);
  });
});
