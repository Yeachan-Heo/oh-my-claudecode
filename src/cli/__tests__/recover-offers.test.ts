import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
  type ReservationOwner,
  type ReserveResult,
  reserveOffer,
  settleOffer,
} from '../../features/session-recovery/offers.js';
import type { ProcessLookup } from '../../features/session-recovery/scan.js';
import { hostnameNow, machineIdNow, recordSessionForRecovery } from '../../../scripts/lib/session-recover.mjs';

const roots: string[] = [];
const savedEnv = { PATH: process.env.PATH, OMC_FAKE_LOG: process.env.OMC_FAKE_LOG, OMC_RECOVER: process.env.OMC_RECOVER };

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  process.env.OMC_RECOVER = '';
});

afterEach(() => {
  process.env.PATH = savedEnv.PATH;
  process.env.OMC_FAKE_LOG = savedEnv.OMC_FAKE_LOG;
  process.env.OMC_RECOVER = savedEnv.OMC_RECOVER;
});

interface Fixture {
  globalRoot: string;
  project: string;
  omcRoot: string;
  bin: string;
  failBin: string;
  log: string;
}

/** A fake command: appends its argv, tab-separated, to the log; it exits 1 when the argv holds `failOn`, else 0. */
function tool(failOn?: string): string {
  const refuse = failOn ? [`for a in "$@"; do if [ "$a" = ${failOn} ]; then exit 1; fi; done`] : [];
  return [
    '#!/bin/sh',
    '{ printf "%s" "$(basename "$0")"; for a in "$@"; do printf "\\t%s" "$a"; done; printf "\\n"; } >> "$OMC_FAKE_LOG"',
    ...refuse,
    'exit 0',
    '',
  ].join('\n');
}

function fixture(): Fixture {
  const base = mkdtempSync(join(tmpdir(), 'omc-recover-offers-'));
  roots.push(base);
  const globalRoot = join(base, 'global');
  const project = join(base, 'project');
  const omcRoot = join(project, '.omc');
  const bin = join(base, 'bin');
  const failBin = join(base, 'fail-bin');
  mkdirSync(join(globalRoot, 'recover'), { recursive: true });
  mkdirSync(join(omcRoot, 'state', 'runs'), { recursive: true });
  for (const dir of [bin, failBin]) {
    mkdirSync(dir, { recursive: true });
    for (const name of ['tmux', 'claude']) {
      const file = join(dir, name);
      writeFileSync(file, tool(dir === failBin && name === 'tmux' ? 'new-session' : undefined));
      chmodSync(file, 0o755);
    }
  }
  writeFileSync(join(globalRoot, 'recover', 'projects.jsonl'), `${JSON.stringify({ projectRoot: project, omcRoot, ts: '2026-12-16T08:00:00Z' })}\n`);
  return { globalRoot, project, omcRoot, bin, failBin, log: join(base, 'calls.log') };
}

function useFake(f: Fixture, bin = f.bin): void {
  process.env.PATH = `${bin}:${savedEnv.PATH ?? ''}`;
  process.env.OMC_FAKE_LOG = f.log;
}

// The host process of the sessions: pid 4242 with start 'HOST', gone. Any other pid is a live process of start 'OWNER'.
const GONE: ProcessLookup = () => null;
const OWNER_ALIVE: ProcessLookup = (pid) => (pid === 4242 ? null : { ppid: 1, start: 'OWNER', args: 'node worker.js' });
const BOOT = 5000;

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

/** One session with an open ralph mode, a recover record (boot 1000, host 4242) and a transcript; returns the transcript path. */
function sessionRow(f: Fixture, sid: string, record: Record<string, unknown> = {}, mtimeSec?: number): string {
  const runs = join(f.omcRoot, 'state', 'runs', 'ledger.jsonl');
  const start = { ts: '2026-12-16T08:00:00Z', run: 'ralph', sessionId: sid, event: 'start' };
  writeFileSync(runs, `${existsSync(runs) ? readFileSync(runs, 'utf-8') : ''}${JSON.stringify(start)}\n`);
  const dir = join(f.omcRoot, 'state', 'sessions', sid);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'ralph-state.json'), JSON.stringify({ active: true, current_phase: 'execution' }));
  const transcript = join(f.project, `${sid}.jsonl`);
  writeFileSync(transcript, `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'done' } })}\n`);
  if (mtimeSec !== undefined) utimesSync(transcript, mtimeSec, mtimeSec);
  writeFileSync(join(dir, 'recover.json'), JSON.stringify({
    cwd: f.project,
    transcript_path: transcript,
    bootTime: 1000,
    permission_mode: 'default',
    pluginRoot: null,
    hostPid: 4242,
    hostStart: 'HOST',
    machineId: machineIdNow(),
    hostname: hostnameNow(),
    ...record,
  }));
  return transcript;
}

// tmuxExec prepends its global flags, so the subcommand is searched for in the argv.
function calls(f: Fixture): string[][] {
  if (!existsSync(f.log)) return [];
  return readFileSync(f.log, 'utf-8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => line.split('\t'))
    .filter((argv) => argv[0] === 'tmux' && argv.includes('new-session'));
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

/** A team leader: its team state of the session, `active` as given. */
function teamState(f: Fixture, sid: string, active: boolean): void {
  const dir = join(f.omcRoot, 'state', 'sessions', sid);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'team-state.json'), JSON.stringify({ active, session_id: sid }));
}

/** The tmux sessions `resume` started, sorted by name. */
function startedSessions(f: Fixture): string[] {
  return calls(f).map((argv) => argv[argv.indexOf('-s') + 1]).sort();
}

function captured(): { lines: string[]; out: (line: string) => void } {
  const lines: string[] = [];
  return { lines, out: (line: string) => lines.push(line) };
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
    expect(second.lines).toEqual(['abc: another process is resuming it; not resumed']);
    expect(calls(f)).toHaveLength(1);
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

  it('auto leaves out a session whose last activity is more than 24 h before the boot; list still shows it', async () => {
    const f = fixture();
    const boot = 2_000_000_000;
    sessionRow(f, 'old', {}, boot - 25 * 3600);
    useFake(f);
    process.env.OMC_RECOVER = '1';
    const settings = { globalRoot: f.globalRoot, bootTime: boot, processInfo: GONE };
    const auto = captured();
    expect(await recoverAutoCommand(settings, auto.out)).toBe(0);
    expect(auto.lines).toEqual([`old: skipped, too old (last activity ${new Date((boot - 25 * 3600) * 1000).toISOString()})`]);
    expect(calls(f)).toHaveLength(0);
    const list = captured();
    expect(await recoverListCommand(settings, list.out)).toBe(0);
    expect(list.lines.join('\n')).toContain('old  interrupted_turn  boot-changed');
  });

  it('auto leaves out a session more than 30 minutes older than the newest of its boot, and keeps a nearer one', async () => {
    const f = fixture();
    const boot = 2_000_000_000;
    sessionRow(f, 'late', {}, boot - 3600);
    sessionRow(f, 'near', {}, boot - 3600 - 29 * 60);
    sessionRow(f, 'early', {}, boot - 3600 - 31 * 60);
    useFake(f);
    process.env.OMC_RECOVER = '1';
    const auto = captured();
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: boot, processInfo: GONE }, auto.out)).toBe(0);
    const skipped = auto.lines.filter((line) => line.includes('skipped'));
    expect(skipped).toEqual([expect.stringContaining('early: skipped, stopped before the restart')]);
    const started = calls(f).map((argv) => argv[argv.indexOf('-s') + 1]).sort();
    expect(started).toEqual(['omc-recover-late', 'omc-recover-near']);
  });

  it('auto keeps the age cutoff after the newest session of a start resumed and left the scan', async () => {
    const f = fixture();
    const boot = 2_000_000_000;
    sessionRow(f, 'late', {}, boot - 3600);
    sessionRow(f, 'early', {}, boot - 3600 - 60 * 60);
    useFake(f);
    process.env.OMC_RECOVER = '1';
    const settings = { globalRoot: f.globalRoot, bootTime: boot, processInfo: GONE };
    const first = captured();
    expect(await recoverAutoCommand(settings, first.out)).toBe(0);
    expect(first.lines.filter((line) => line.includes('skipped'))).toEqual([expect.stringContaining('early: skipped, stopped before the restart')]);
    expect(startedSessions(f)).toEqual(['omc-recover-late']);

    // SessionStart of the resumed session wrote a new host in this boot: it is no longer an interrupted candidate.
    sessionRow(f, 'late', { hostPid: 4343, hostStart: 'HOST-4343', bootTime: boot }, boot - 1800);
    const alive: ProcessLookup = (pid) => (pid === 4343 ? { ppid: 1, start: 'HOST-4343', args: 'claude --resume late' } : null);
    const second = captured();
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: boot, processInfo: alive }, second.out)).toBe(0);
    expect(second.lines.filter((line) => line.includes('skipped'))).toEqual([expect.stringContaining('early: skipped, stopped before the restart')]);
    expect(startedSessions(f)).toEqual(['omc-recover-late']);
  });

  it('auto does not record the activity of a host-exited session of the current start: the idle session of that start resumes after the restart', async () => {
    const f = fixture();
    const boot = 2_000_000_000;
    const restart = boot + 2 * 60 * 60;
    // Idle since an hour before the boot; its host lives until the restart.
    sessionRow(f, 'idle', { bootTime: boot, hostPid: 4343, hostStart: 'HOST-IDLE' }, boot - 3600);
    // Its host ended in this boot (a crash): 59 minutes after the idle session's last activity.
    sessionRow(f, 'crash', { bootTime: boot }, boot - 60);
    useFake(f);
    process.env.OMC_RECOVER = '1';
    const hostAlive: ProcessLookup = (pid) => (pid === 4343 ? { ppid: 1, start: 'HOST-IDLE', args: 'claude --resume idle' } : null);
    const beforeRestart = captured();
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: boot, processInfo: hostAlive }, beforeRestart.out)).toBe(0);
    expect(beforeRestart.lines).toEqual([]);
    expect(existsSync(join(f.globalRoot, 'recover', 'age-cutoffs.json'))).toBe(false);

    // The crashed session was resumed by hand and ended normally: it no longer appears in the scan.
    const ledger = join(f.omcRoot, 'state', 'runs', 'ledger.jsonl');
    writeFileSync(ledger, `${readFileSync(ledger, 'utf-8')}${JSON.stringify({ ts: '2026-12-16T09:00:00Z', run: 'ralph', sessionId: 'crash', event: 'end' })}\n`);

    const afterRestart = captured();
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: restart, processInfo: GONE }, afterRestart.out)).toBe(0);
    expect(afterRestart.lines.filter((line) => line.includes('skipped'))).toEqual([]);
    expect(startedSessions(f)).toEqual(['omc-recover-idle']);
  });

  it('auto groups boot times within the restart tolerance: a 1 s shift does not take a session out of the 30 minute limit', async () => {
    const f = fixture();
    const boot = 2_000_000_000;
    sessionRow(f, 'late', {}, boot - 3600);
    sessionRow(f, 'early', { bootTime: 1001 }, boot - 3600 - 59 * 60);
    useFake(f);
    process.env.OMC_RECOVER = '1';
    const auto = captured();
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: boot, processInfo: GONE }, auto.out)).toBe(0);
    expect(auto.lines.filter((line) => line.includes('skipped'))).toEqual([expect.stringContaining('early: skipped, stopped before the restart')]);
    expect(startedSessions(f)).toEqual(['omc-recover-late']);
  });

  it('auto does not group boot times more than the restart tolerance apart: each is judged on its own start', async () => {
    const f = fixture();
    const boot = 2_000_000_000;
    sessionRow(f, 'late', {}, boot - 3600);
    sessionRow(f, 'far', { bootTime: 1000 + 121 }, boot - 3600 - 59 * 60);
    useFake(f);
    process.env.OMC_RECOVER = '1';
    const auto = captured();
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: boot, processInfo: GONE }, auto.out)).toBe(0);
    expect(auto.lines.filter((line) => line.includes('skipped'))).toEqual([]);
    expect(startedSessions(f)).toEqual(['omc-recover-far', 'omc-recover-late']);
  });

  it('auto saves distinct boot estimates within tolerance so a second run still skips every start the newest covered', async () => {
    const f = fixture();
    const boot = 2_000_000_000;
    sessionRow(f, 'a', { bootTime: 1000 }, boot - 3600 - 60 * 60);
    sessionRow(f, 'b', { bootTime: 1001 }, boot - 3600);
    sessionRow(f, 'c', { bootTime: 1121 }, boot - 3600 - 60 * 60);
    useFake(f);
    process.env.OMC_RECOVER = '1';
    const first = captured();
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: boot, processInfo: GONE }, first.out)).toBe(0);
    expect(first.lines.filter((line) => line.includes('skipped'))).toEqual([
      expect.stringContaining('a: skipped, stopped before the restart'),
      expect.stringContaining('c: skipped, stopped before the restart'),
    ]);
    expect(startedSessions(f)).toEqual(['omc-recover-b']);

    // The resumed session starts a host in this boot and leaves the scan.
    sessionRow(f, 'b', { hostPid: 4343, hostStart: 'HOST-B', bootTime: boot }, boot - 1800);
    const alive: ProcessLookup = (pid) => (pid === 4343 ? { ppid: 1, start: 'HOST-B', args: 'claude --resume b' } : null);
    const second = captured();
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: boot, processInfo: alive }, second.out)).toBe(0);
    expect(second.lines.filter((line) => line.includes('skipped'))).toEqual([
      expect.stringContaining('a: skipped, stopped before the restart'),
      expect.stringContaining('c: skipped, stopped before the restart'),
    ]);
    expect(startedSessions(f)).toEqual(['omc-recover-b']);
  });

  it('auto does not save an age cutoff for a candidate whose record changed after the scan', async () => {
    const f = fixture();
    const boot = 2_000_000_000;
    sessionRow(f, 'abc', {}, boot - 3600);
    useFake(f);
    process.env.OMC_RECOVER = '1';
    let updated = false;
    const lookup: ProcessLookup = (pid) => {
      if (pid === 4242 && !updated) {
        updated = true;
        // Another window resumed abc: its record now names this boot and its live activity.
        sessionRow(f, 'abc', { bootTime: boot, hostPid: 4343, hostStart: 'HOST-NEW' }, boot - 60);
        return null;
      }
      if (pid === 4343) return { ppid: 1, start: 'HOST-NEW', args: 'claude --resume abc' };
      return null;
    };
    const first = captured();
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: boot, processInfo: lookup }, first.out)).toBe(2);
    expect(updated).toBe(true);
    const path = join(f.globalRoot, 'recover', 'age-cutoffs.json');
    const saved = existsSync(path) ? (JSON.parse(readFileSync(path, 'utf-8')) as { cutoffs: Array<{ boot_time: number | null }> }).cutoffs : [];
    expect(saved.filter((entry) => entry.boot_time === boot)).toEqual([]);

    // abc ended normally; after a restart the only interrupted session of that previous boot must still resume.
    const ledger = join(f.omcRoot, 'state', 'runs', 'ledger.jsonl');
    writeFileSync(ledger, `${readFileSync(ledger, 'utf-8')}${JSON.stringify({ ts: '2026-12-16T09:00:00Z', run: 'ralph', sessionId: 'abc', event: 'end' })}\n`);
    sessionRow(f, 'victim', { bootTime: boot }, boot - 3600 - 59 * 60);
    const afterRestart = captured();
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: boot + 2 * 60 * 60, processInfo: GONE }, afterRestart.out)).toBe(0);
    expect(afterRestart.lines.filter((line) => line.includes('skipped'))).toEqual([]);
    expect(startedSessions(f)).toEqual(['omc-recover-victim']);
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
    expect(dismissOffers(f.globalRoot, [{ ...target, omcRoot: f.omcRoot }], OWNER_ALIVE, now)).toEqual({ held: ['abc'], changed: [] });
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
    expect(markLaunching(f.globalRoot, target, { pid: 777, start: 'OTHER' }, now)).toBe(false);
    expect(reserve(now).outcome).toBe('reserved');

    expect(markLaunching(f.globalRoot, target, second, now)).toBe(true);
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
    expect(markLaunching(f.globalRoot, target, mine, now)).toBe(true);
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
      expect(dismissOffers(f.globalRoot, [scanned], OWNER_ALIVE, Date.now())).toEqual({ held: [], changed: ['abc'] });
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
    expect(dismissOffers(f.globalRoot, [{ ...target, omcRoot: f.omcRoot }], GONE, Date.now())).toEqual({ held: [], changed: [] });
    expect(savedOffers(f)).toMatchObject([{ session_id: 'abc', state: 'dismissed' }]);
  });

  it('a reservation older than ten minutes does not hold: dismiss takes the interruption', () => {
    const f = fixture();
    sessionRow(f, 'abc');
    const target = { sessionId: 'abc', interruption: interruptionOf(f.omcRoot, 'abc') };
    writeReservation(f, target, Date.now() - 11 * 60_000);
    expect(dismissOffers(f.globalRoot, [{ ...target, omcRoot: f.omcRoot }], OWNER_ALIVE, Date.now())).toEqual({ held: [], changed: [] });
    expect(savedOffers(f)).toMatchObject([{ session_id: 'abc', state: 'dismissed' }]);
  });

  it('a team worker writes no recovery record, while an ordinary session with the same switch does', () => {
    const f = fixture();
    const base = { omcRoot: f.omcRoot, directory: f.project, data: {}, lookup: GONE };
    recordSessionForRecovery({ ...base, sessionId: 'worker', env: { OMC_RECOVER: '1', OMC_STATE_DIR: f.globalRoot, OMC_TEAM_WORKER: 'team/worker-1' } });
    expect(existsSync(join(f.omcRoot, 'state', 'sessions', 'worker', 'recover.json'))).toBe(false);
    recordSessionForRecovery({ ...base, sessionId: 'lead', env: { OMC_RECOVER: '1', OMC_STATE_DIR: f.globalRoot } });
    expect(existsSync(join(f.omcRoot, 'state', 'sessions', 'lead', 'recover.json'))).toBe(true);
  });

  it('a team worker starting an existing session id clears its old host so the live worker is not listed', async () => {
    const f = fixture();
    sessionRow(f, 'worker');
    const base = { omcRoot: f.omcRoot, directory: f.project, data: {}, lookup: GONE };
    recordSessionForRecovery({ ...base, sessionId: 'worker', env: { OMC_RECOVER: '1', OMC_STATE_DIR: f.globalRoot, OMC_TEAM_WORKER: 'team/worker-1' } });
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

  it('auto does not take an old session for a team leader because of a project-wide legacy team state', async () => {
    const f = fixture();
    const boot = 2_000_000_000;
    sessionRow(f, 'lead', {}, boot - 25 * 3600);
    writeFileSync(join(f.omcRoot, 'state', 'team-state.json'), JSON.stringify({ active: true }));
    useFake(f);
    process.env.OMC_RECOVER = '1';
    const io = captured();
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: boot, processInfo: GONE }, io.out)).toBe(0);
    expect(calls(f)).toHaveLength(0);
  });

  it.each([[true, true], [false, false]])('a team leader more than 24 h older than the boot is resumed only while its team is active (active %s)', async (active, resumed) => {
    const f = fixture();
    const boot = 2_000_000_000;
    sessionRow(f, 'lead', {}, boot - 25 * 3600);
    teamState(f, 'lead', active);
    useFake(f);
    process.env.OMC_RECOVER = '1';
    const auto = captured();
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: boot, processInfo: GONE }, auto.out)).toBe(0);
    expect(auto.lines.filter((line) => line.includes('skipped'))).toEqual(resumed ? [] : [expect.stringContaining('lead: skipped, too old')]);
    expect(startedSessions(f)).toEqual(resumed ? ['omc-recover-lead'] : []);
  });

  it.each([[true, true], [false, false]])('a team leader more than 30 min older than the newest of its boot is resumed only while its team is active (active %s)', async (active, resumed) => {
    const f = fixture();
    const boot = 2_000_000_000;
    sessionRow(f, 'lead', {}, boot - 3600 - 31 * 60);
    sessionRow(f, 'newer', {}, boot - 3600);
    teamState(f, 'lead', active);
    useFake(f);
    process.env.OMC_RECOVER = '1';
    const auto = captured();
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: boot, processInfo: GONE }, auto.out)).toBe(0);
    expect(auto.lines.filter((line) => line.includes('skipped'))).toEqual(resumed ? [] : [expect.stringContaining('lead: skipped, stopped before the restart')]);
    expect(startedSessions(f)).toEqual(resumed ? ['omc-recover-lead', 'omc-recover-newer'] : ['omc-recover-newer']);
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
