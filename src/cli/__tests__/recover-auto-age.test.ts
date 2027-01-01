import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { recoverAutoCommand, recoverListCommand } from '../commands/recover.js';
import type { ProcessLookup } from '../../features/session-recovery/scan.js';
import { hostnameNow, machineIdNow } from '../../../scripts/lib/session-recover.mjs';
import { type Fixture, GONE, calls, captured, fixture, roots, savedEnv, sessionRow, startedSessions, useFake } from './recover-offers-fixture.js';

// Lets one test make reading the saved age cutoffs fail, as a transient I/O error does. `onActivityStat` runs once, on the first
// stat of a transcript after the saved cutoffs were read: that is where a resume can land between the two reads of a record.
const fsControl = vi.hoisted(() => ({
  cutoffReadFault: null as (Error & { code?: string }) | null,
  onActivityStat: null as (() => void) | null,
  armActivityStat: false,
}));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
      if (String(args[0]).endsWith('age-cutoffs.json')) {
        if (fsControl.cutoffReadFault) throw fsControl.cutoffReadFault;
        if (fsControl.onActivityStat) fsControl.armActivityStat = true;
      }
      return actual.readFileSync(...args);
    }) as typeof actual.readFileSync,
    statSync: ((...args: Parameters<typeof actual.statSync>) => {
      if (fsControl.armActivityStat && String(args[0]).endsWith('.jsonl')) {
        const hook = fsControl.onActivityStat;
        fsControl.armActivityStat = false;
        fsControl.onActivityStat = null;
        hook?.();
      }
      return actual.statSync(...args);
    }) as typeof actual.statSync,
  };
});

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  process.env.OMC_RECOVER = '';
});

afterEach(() => {
  fsControl.cutoffReadFault = null;
  fsControl.onActivityStat = null;
  fsControl.armActivityStat = false;
  process.env.PATH = savedEnv.PATH;
  process.env.OMC_FAKE_LOG = savedEnv.OMC_FAKE_LOG;
  process.env.OMC_RECOVER = savedEnv.OMC_RECOVER;
});

/** A team leader: its team state of the session, `active` as given. */
function teamState(f: Fixture, sid: string, active: boolean): void {
  const dir = join(f.omcRoot, 'state', 'sessions', sid);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'team-state.json'), JSON.stringify({ active, session_id: sid }));
}

/** Writes the saved age cutoffs file as given. */
function writeCutoffs(f: Fixture, file: Record<string, unknown>): void {
  writeFileSync(join(f.globalRoot, 'recover', 'age-cutoffs.json'), JSON.stringify(file));
}

function savedCutoffs(f: Fixture): { schema_version: number; cutoffs: Array<Record<string, unknown>>; [field: string]: unknown } {
  return JSON.parse(readFileSync(join(f.globalRoot, 'recover', 'age-cutoffs.json'), 'utf-8')) as {
    schema_version: number;
    cutoffs: Array<Record<string, unknown>>;
    [field: string]: unknown;
  };
}

async function waitForFile(path: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('omc recover offers', () => {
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

  it('auto resumes nothing when the saved age cutoffs cannot be read after the newest session left the scan', async () => {
    const f = fixture();
    const boot = 2_000_000_000;
    sessionRow(f, 'late', {}, boot - 3600);
    sessionRow(f, 'early', {}, boot - 3600 - 60 * 60);
    useFake(f);
    process.env.OMC_RECOVER = '1';
    const settings = { globalRoot: f.globalRoot, bootTime: boot, processInfo: GONE };
    expect(await recoverAutoCommand(settings, captured().out)).toBe(0);
    expect(startedSessions(f)).toEqual(['omc-recover-late']);

    // SessionStart of the resumed session wrote a new host in this boot: it is no longer an interrupted candidate.
    sessionRow(f, 'late', { hostPid: 4343, hostStart: 'HOST-4343', bootTime: boot }, boot - 1800);
    const alive: ProcessLookup = (pid) => (pid === 4343 ? { ppid: 1, start: 'HOST-4343', args: 'claude --resume late' } : null);
    fsControl.cutoffReadFault = Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
    const failed = captured();
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: boot, processInfo: alive }, failed.out)).toBe(1);
    expect(failed.lines).toEqual([expect.stringMatching(/^age cutoffs not available: .*EIO.*; nothing resumed$/)]);
    expect(startedSessions(f)).toEqual(['omc-recover-late']);

    // The next run reads the valid checkpoint again and still skips the older session of the same start.
    fsControl.cutoffReadFault = null;
    const retried = captured();
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: boot, processInfo: alive }, retried.out)).toBe(0);
    expect(retried.lines.filter((line) => line.includes('skipped'))).toEqual([expect.stringContaining('early: skipped, stopped before the restart')]);
    expect(startedSessions(f)).toEqual(['omc-recover-late']);
  });

  it('auto refuses an invalid saved age cutoffs file instead of starting from an empty checkpoint', async () => {
    const f = fixture();
    const boot = 2_000_000_000;
    sessionRow(f, 'late', {}, boot - 3600);
    sessionRow(f, 'early', {}, boot - 3600 - 60 * 60);
    useFake(f);
    process.env.OMC_RECOVER = '1';
    const settings = { globalRoot: f.globalRoot, bootTime: boot, processInfo: GONE };
    const path = join(f.globalRoot, 'recover', 'age-cutoffs.json');
    writeFileSync(path, '{not json');
    const unparsable = captured();
    expect(await recoverAutoCommand(settings, unparsable.out)).toBe(1);
    expect(unparsable.lines).toEqual([expect.stringContaining(`age cutoffs not available: ${path} is not valid JSON`)]);
    expect(startedSessions(f)).toEqual([]);

    writeCutoffs(f, { schema_version: 1, cutoffs: [{ boot_time: 'yesterday', newest_ms: 0, at: 'not a date' }] });
    const invalid = captured();
    expect(await recoverAutoCommand(settings, invalid.out)).toBe(1);
    expect(invalid.lines).toEqual([expect.stringContaining(`age cutoffs not available: ${path} is not a valid age cutoffs file: `)]);
    expect(startedSessions(f)).toEqual([]);
  });

  it('a cutoff that names only a machine id governs that machine: the session it leaves out is not resumed', async () => {
    const f = fixture();
    const boot = 2_000_000_000;
    sessionRow(f, 'victim', {}, boot - 3600);
    useFake(f);
    process.env.OMC_RECOVER = '1';
    writeCutoffs(f, {
      schema_version: 1,
      cutoffs: [{ boot_time: 1000, newest_ms: (boot - 60) * 1000, at: new Date().toISOString(), machine_id: machineIdNow() }],
    });
    const io = captured();
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: boot, processInfo: GONE }, io.out)).toBe(0);
    expect(io.lines.filter((line) => line.includes('skipped'))).toEqual([expect.stringContaining('victim: skipped, stopped before the restart')]);
    expect(startedSessions(f)).toEqual([]);
  });

  it('auto stops when a session record changes while its activity is read, and resumes nothing', async () => {
    const f = fixture();
    const boot = 2_000_000_000;
    sessionRow(f, 'victim', {}, boot - 3600);
    useFake(f);
    process.env.OMC_RECOVER = '1';
    // A resume writes the record and the transcript between the two reads of the record around the activity read.
    fsControl.onActivityStat = () => {
      sessionRow(f, 'victim', { hostPid: 4343, hostStart: 'HOST-4343' }, boot + 60);
    };
    const io = captured();
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: boot, processInfo: GONE }, io.out)).toBe(1);
    expect(io.lines).toEqual([expect.stringMatching(/^age cutoffs not available: victim: its session record changed while its activity was read; nothing resumed$/)]);
    expect(startedSessions(f)).toEqual([]);
  });

  it('auto resumes nothing while the age cutoff cannot be saved, and resumes only the newest session afterwards', async () => {
    const f = fixture();
    const boot = 2_000_000_000;
    sessionRow(f, 'late', {}, boot - 3600);
    sessionRow(f, 'early', {}, boot - 3600 - 60 * 60);
    useFake(f);
    process.env.OMC_RECOVER = '1';
    const settings = { globalRoot: f.globalRoot, bootTime: boot, processInfo: GONE };
    const cutoffPath = join(f.globalRoot, 'recover', 'age-cutoffs.json');
    mkdirSync(cutoffPath, { recursive: true });
    const first = captured();
    expect(await recoverAutoCommand(settings, first.out)).toBe(1);
    expect(first.lines).toEqual([expect.stringMatching(/^age cutoffs not available: .*; nothing resumed$/)]);
    expect(startedSessions(f)).toEqual([]);

    rmSync(cutoffPath, { recursive: true });
    const second = captured();
    expect(await recoverAutoCommand(settings, second.out)).toBe(0);
    expect(second.lines.filter((line) => line.includes('skipped'))).toEqual([expect.stringContaining('early: skipped, stopped before the restart')]);
    expect(startedSessions(f)).toEqual(['omc-recover-late']);
  });

  it('auto reads the saved cutoffs under the lock a concurrent run saves them with', async () => {
    const f = fixture();
    const boot = 2_000_000_000;
    // A concurrent auto resumed `late`: SessionStart rewrote its record to the live host of this boot, and the run saved its
    // cutoff before resuming it.
    sessionRow(f, 'late', { hostPid: 4343, hostStart: 'HOST-4343', bootTime: boot }, boot - 1800);
    sessionRow(f, 'early', {}, boot - 3600 - 60 * 60);
    useFake(f);
    process.env.OMC_RECOVER = '1';
    const alive: ProcessLookup = (pid) => (pid === 4343 ? { ppid: 1, start: 'HOST-4343', args: 'claude --resume late' } : null);
    const lockPath = join(f.globalRoot, 'recover', 'age-cutoffs.json.lock');
    const marker = join(f.globalRoot, 'lock-held');
    const cutoffPath = join(f.globalRoot, 'recover', 'age-cutoffs.json');
    const cutoff = JSON.stringify({
      schema_version: 1,
      cutoffs: [{ boot_time: 1000, newest_ms: (boot - 3600) * 1000, at: new Date().toISOString() }],
    });
    // Another auto holds the lock while it saves the cutoff of the start, then releases it.
    const script = `
      const { writeFileSync, unlinkSync } = require('node:fs');
      const [lockPath, marker, cutoffPath, delayMs, content] = process.argv.slice(1);
      writeFileSync(lockPath, JSON.stringify({ pid: process.pid, timestamp: Date.now() }));
      writeFileSync(marker, 'held');
      setTimeout(() => {
        writeFileSync(cutoffPath, content);
        unlinkSync(lockPath);
        process.exit(0);
      }, Number(delayMs));
    `;
    // The hold is long compared with a run that does not wait for the lock, so such a run reads the cutoffs before they are saved.
    const child = spawn(process.execPath, ['-e', script, lockPath, marker, cutoffPath, '1500', cutoff], { stdio: 'ignore' });
    try {
      await waitForFile(marker);
      const auto = captured();
      expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: boot, processInfo: alive }, auto.out)).toBe(0);
      expect(auto.lines.filter((line) => line.includes('skipped'))).toEqual([expect.stringContaining('early: skipped, stopped before the restart')]);
      expect(startedSessions(f)).toEqual([]);
    } finally {
      child.kill();
    }
  });

  it('auto does not count the new activity of a session restarted after the scan toward the cohort verdicts', async () => {
    const f = fixture();
    const boot = 2_000_000_000;
    sessionRow(f, 'restarted', {}, boot - 3600);
    sessionRow(f, 'victim', {}, boot - 3600);
    useFake(f);
    process.env.OMC_RECOVER = '1';
    let changed = false;
    const lookup: ProcessLookup = (pid) => {
      if (pid === 4242 && !changed) {
        changed = true;
        // Another window starts it with OMC_RECOVER off: the host is cleared, the old boot time stays, and its transcript is written.
        sessionRow(f, 'restarted', { hostPid: null, hostStart: null }, boot + 60);
      }
      return null;
    };
    const io = captured();
    await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: boot, processInfo: lookup }, io.out);
    expect(changed).toBe(true);
    expect(io.lines.filter((line) => line.includes('skipped'))).toEqual([]);
    expect(startedSessions(f)).toEqual(['omc-recover-victim']);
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

  it('auto does not let a host-exited session within the restart tolerance suppress a restart-interrupted session', async () => {
    const f = fixture();
    const boot = 2_000_000_000;
    // boot - 121 is boot-changed and boot - 1 is host-exited, yet the two estimates are 120 s apart (within tolerance).
    sessionRow(f, 'victim', { bootTime: boot - 121 }, boot - 121);
    sessionRow(f, 'crashed', { bootTime: boot - 1 }, boot + 3600);
    useFake(f);
    process.env.OMC_RECOVER = '1';
    const auto = captured();
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: boot, processInfo: GONE }, auto.out)).toBe(0);
    expect(auto.lines.filter((line) => line.includes('skipped'))).toEqual([]);
    expect(startedSessions(f)).toEqual(['omc-recover-victim']);
    expect(savedCutoffs(f).cutoffs).toEqual([
      expect.objectContaining({ boot_time: boot - 121, newest_ms: (boot - 121) * 1000 }),
    ]);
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

  it('a saved age cutoff older than 30 days is dropped by the next write, one a minute younger stays', async () => {
    const f = fixture();
    const boot = 2_000_000_000;
    const now = Date.now();
    const day = 24 * 60 * 60_000;
    // The restart row is a session of boot time 1000, which no saved cutoff has, so the run writes the file.
    sessionRow(f, 'victim', {}, boot - 3600);
    useFake(f);
    process.env.OMC_RECOVER = '1';
    writeCutoffs(f, {
      schema_version: 1,
      cutoffs: [
        { boot_time: 4000, newest_ms: (boot - 7200) * 1000, at: new Date(now - 30 * day - 60_000).toISOString() },
        { boot_time: 5000, newest_ms: (boot - 7200) * 1000, at: new Date(now - 30 * day + 60_000).toISOString() },
      ],
    });
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: boot, processInfo: GONE }, captured().out)).toBe(0);
    expect(savedCutoffs(f).cutoffs.map((entry) => entry.boot_time).sort()).toEqual([1000, 5000]);
  });

  it('a saved age cutoff older than 30 days whose start comes up again in the run stays, with a fresh at', async () => {
    const f = fixture();
    const boot = 2_000_000_000;
    const now = Date.now();
    const day = 24 * 60 * 60_000;
    // The session's record names boot time 1000, the boot time of the expired cutoff.
    sessionRow(f, 'victim', {}, boot - 3600);
    useFake(f);
    process.env.OMC_RECOVER = '1';
    writeCutoffs(f, { schema_version: 1, cutoffs: [{ boot_time: 1000, newest_ms: (boot - 7200) * 1000, at: new Date(now - 31 * day).toISOString() }] });
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: boot, processInfo: GONE }, captured().out)).toBe(0);
    expect(savedCutoffs(f).cutoffs).toHaveLength(1);
    expect(savedCutoffs(f).cutoffs[0]).toMatchObject({ boot_time: 1000, newest_ms: (boot - 3600) * 1000 });
    expect(Date.parse(savedCutoffs(f).cutoffs[0].at as string)).toBeGreaterThanOrEqual(now);
  });

  it('auto refreshes an expired saved cutoff that still governs a nearby boot estimate, so pruning keeps it for the next run', async () => {
    const f = fixture();
    const boot = 2_000_000_000;
    const now = Date.now();
    const day = 24 * 60 * 60_000;
    // The remaining session's boot estimate is within the restart tolerance of the saved cutoff's boot time.
    sessionRow(f, 'early', { bootTime: 1001 }, boot - 3600 - 60 * 60);
    useFake(f);
    process.env.OMC_RECOVER = '1';
    writeCutoffs(f, { schema_version: 1, cutoffs: [{ boot_time: 1000, newest_ms: (boot - 3600) * 1000, at: new Date(now - 31 * day).toISOString() }] });
    const first = captured();
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: boot, processInfo: GONE }, first.out)).toBe(0);
    expect(first.lines.filter((line) => line.includes('skipped'))).toEqual([expect.stringContaining('early: skipped, stopped before the restart')]);
    expect(startedSessions(f)).toEqual([]);
    const governing = savedCutoffs(f).cutoffs.find((entry) => entry.boot_time === 1000);
    expect(governing).toMatchObject({ boot_time: 1000, newest_ms: (boot - 3600) * 1000 });
    expect(Date.parse(governing?.at as string)).toBeGreaterThanOrEqual(now);

    const second = captured();
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: boot, processInfo: GONE }, second.out)).toBe(0);
    expect(second.lines.filter((line) => line.includes('skipped'))).toEqual([expect.stringContaining('early: skipped, stopped before the restart')]);
    expect(startedSessions(f)).toEqual([]);
  });

  it('auto refreshes every expired saved cutoff that matches a current row and keeps their distinct boot values', async () => {
    const f = fixture();
    const boot = 2_000_000_000;
    const now = Date.now();
    const day = 24 * 60 * 60_000;
    sessionRow(f, 'victim', { bootTime: 1001 }, boot - 3600);
    useFake(f);
    process.env.OMC_RECOVER = '1';
    writeCutoffs(f, {
      schema_version: 1,
      cutoffs: [
        { boot_time: 1000, newest_ms: (boot - 7200) * 1000, at: new Date(now - 31 * day).toISOString() },
        { boot_time: 1001, newest_ms: (boot - 7200) * 1000, at: new Date(now - 31 * day).toISOString() },
      ],
    });
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: boot, processInfo: GONE }, captured().out)).toBe(0);
    const kept = savedCutoffs(f).cutoffs;
    expect(kept.map(({ boot_time, newest_ms }) => ({ boot_time, newest_ms }))).toEqual([
      { boot_time: 1000, newest_ms: (boot - 7200) * 1000 },
      { boot_time: 1001, newest_ms: (boot - 3600) * 1000 },
    ]);
    for (const entry of kept) expect(Date.parse(entry.at as string)).toBeGreaterThanOrEqual(now);
  });

  it('auto ignores a saved age cutoff of another machine and leaves it untouched', async () => {
    const f = fixture();
    const boot = 2_000_000_000;
    const at = new Date(Date.now() - 60_000).toISOString();
    // Its boot estimate is within tolerance of the saved cutoff's boot time, so only the machine identity separates them.
    sessionRow(f, 'victim', { bootTime: 1001 }, boot - 3600 - 60 * 60);
    useFake(f);
    process.env.OMC_RECOVER = '1';
    writeCutoffs(f, {
      schema_version: 1,
      cutoffs: [{
        boot_time: 1000,
        newest_ms: (boot - 3600) * 1000,
        at,
        machine_id: 'another-machine',
        note: 'kept',
      }],
    });
    const auto = captured();
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: boot, processInfo: GONE }, auto.out)).toBe(0);
    expect(auto.lines.filter((line) => line.includes('skipped'))).toEqual([]);
    expect(startedSessions(f)).toEqual(['omc-recover-victim']);
    expect(savedCutoffs(f).cutoffs.find((entry) => entry.boot_time === 1000)).toEqual({
      boot_time: 1000,
      newest_ms: (boot - 3600) * 1000,
      at,
      machine_id: 'another-machine',
      note: 'kept',
    });
  });

  it('auto ignores a saved age cutoff of the same machine id but another host name', async () => {
    const f = fixture();
    const boot = 2_000_000_000;
    const at = new Date(Date.now() - 60_000).toISOString();
    // Containers can share a machine id: only the host name separates their cutoffs.
    sessionRow(f, 'victim', { bootTime: 1001 }, boot - 3600 - 60 * 60);
    useFake(f);
    process.env.OMC_RECOVER = '1';
    writeCutoffs(f, {
      schema_version: 1,
      cutoffs: [{
        boot_time: 1000,
        newest_ms: (boot - 3600) * 1000,
        at,
        machine_id: machineIdNow(),
        hostname: `${hostnameNow()}-another-container`,
      }],
    });
    const auto = captured();
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: boot, processInfo: GONE }, auto.out)).toBe(0);
    expect(auto.lines.filter((line) => line.includes('skipped'))).toEqual([]);
    expect(startedSessions(f)).toEqual(['omc-recover-victim']);
    expect(savedCutoffs(f).cutoffs.find((entry) => entry.boot_time === 1000)).toMatchObject({
      boot_time: 1000,
      newest_ms: (boot - 3600) * 1000,
      machine_id: machineIdNow(),
      hostname: `${hostnameNow()}-another-container`,
    });
  });

  it('auto applies a saved age cutoff stamped with the current machine identity and stamps the cutoffs it writes', async () => {
    const f = fixture();
    const boot = 2_000_000_000;
    const now = Date.now();
    const at = new Date(now - 60_000).toISOString();
    sessionRow(f, 'early', { bootTime: 1001 }, boot - 3600 - 60 * 60);
    useFake(f);
    process.env.OMC_RECOVER = '1';
    writeCutoffs(f, {
      schema_version: 1,
      cutoffs: [{
        boot_time: 1000,
        newest_ms: (boot - 3600) * 1000,
        at,
        machine_id: machineIdNow(),
        hostname: hostnameNow(),
      }],
    });
    const auto = captured();
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: boot, processInfo: GONE }, auto.out)).toBe(0);
    expect(auto.lines.filter((line) => line.includes('skipped'))).toEqual([expect.stringContaining('early: skipped, stopped before the restart')]);
    expect(startedSessions(f)).toEqual([]);
    expect(savedCutoffs(f).cutoffs).toEqual(expect.arrayContaining([
      expect.objectContaining({ boot_time: 1001, machine_id: machineIdNow(), hostname: hostnameNow() }),
    ]));
  });

  it('fields this code does not know in age-cutoffs.json are kept on the file and on a cutoff', async () => {
    const f = fixture();
    const boot = 2_000_000_000;
    sessionRow(f, 'victim', {}, boot - 3600);
    useFake(f);
    process.env.OMC_RECOVER = '1';
    writeCutoffs(f, {
      schema_version: 1,
      written_by: 'a later version',
      cutoffs: [{ boot_time: 5000, newest_ms: (boot - 7200) * 1000, at: new Date().toISOString(), note: 'kept' }],
    });
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: boot, processInfo: GONE }, captured().out)).toBe(0);
    const saved = savedCutoffs(f);
    expect(saved).toMatchObject({ written_by: 'a later version' });
    expect(saved.cutoffs).toEqual(expect.arrayContaining([expect.objectContaining({ boot_time: 5000, note: 'kept' })]));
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

  it.each([
    ['its team is active', { leader_session_id: 'lead', lifecycle_state: 'active' }, true],
    ['its team is shutting down', { leader_session_id: 'lead', lifecycle_state: 'shutting_down' }, true],
    ['its team was saved without a lifecycle', { leader_session_id: 'lead' }, true],
    ['its team is stopped', { leader_session_id: 'lead', lifecycle_state: 'stopped' }, false],
    ['another session leads the team', { leader_session_id: 'other', lifecycle_state: 'active' }, false],
  ])('the age limits spare the leader of a team that omc team started: %s', async (_name, config, resumed) => {
    const f = fixture();
    const boot = 2_000_000_000;
    sessionRow(f, 'lead', {}, boot - 3600 - 31 * 60);
    sessionRow(f, 'newer', {}, boot - 3600);
    // A team directory without a config and a stray file are not teams.
    mkdirSync(join(f.omcRoot, 'state', 'team', 'empty'), { recursive: true });
    writeFileSync(join(f.omcRoot, 'state', 'team', 'notes.txt'), '');
    mkdirSync(join(f.omcRoot, 'state', 'team', 'alpha'));
    // A team config lists its workers, as omc team writes it; a config without them is unreadable, not a team.
    writeFileSync(join(f.omcRoot, 'state', 'team', 'alpha', 'config.json'), JSON.stringify({ workers: [], ...config }));
    useFake(f);
    process.env.OMC_RECOVER = '1';
    const auto = captured();
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: boot, processInfo: GONE }, auto.out)).toBe(0);
    expect(auto.lines.filter((line) => line.includes('skipped'))).toEqual(resumed ? [] : [expect.stringContaining('lead: skipped, stopped before the restart')]);
    expect(startedSessions(f)).toEqual(resumed ? ['omc-recover-lead', 'omc-recover-newer'] : ['omc-recover-newer']);
  });

  it.each(['{', '[]', '{"leader_session_id":5}'])('auto resumes nothing while a team config is damaged: %s', async (text) => {
    const f = fixture();
    const boot = 2_000_000_000;
    sessionRow(f, 'lead', {}, boot - 25 * 3600);
    mkdirSync(join(f.omcRoot, 'state', 'team', 'alpha'), { recursive: true });
    writeFileSync(join(f.omcRoot, 'state', 'team', 'alpha', 'config.json'), text);
    useFake(f);
    process.env.OMC_RECOVER = '1';
    const auto = captured();
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: boot, processInfo: GONE }, auto.out)).toBe(1);
    expect(auto.lines.at(-1)).toMatch(/^age cutoffs not available: .*; nothing resumed$/);
    expect(startedSessions(f)).toEqual([]);
  });

  it.each([
    ['ralph-state.json', '{"active":"true"}', 'active'],
    ['turn.json', '{"state":1}', 'state'],
  ])('auto resumes nothing while %s of the newest session has a field of the wrong type', async (name, text, field) => {
    const f = fixture();
    const boot = 2_000_000_000;
    sessionRow(f, 'late', {}, boot - 3600);
    sessionRow(f, 'early', {}, boot - 2 * 3600);
    const path = join(f.omcRoot, 'state', 'sessions', 'late', name);
    writeFileSync(path, text);
    useFake(f);
    process.env.OMC_RECOVER = '1';
    const auto = captured();
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: boot, processInfo: GONE }, auto.out)).toBe(1);
    expect(auto.lines).toEqual([expect.stringContaining(`could not be read: ${path}: not a valid state: ${field} is not `), 'the scan is not complete; nothing resumed']);
    expect(startedSessions(f)).toEqual([]);
    expect(existsSync(join(f.globalRoot, 'recover', 'age-cutoffs.json'))).toBe(false);
  });
});
