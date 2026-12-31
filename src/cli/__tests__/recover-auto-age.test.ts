import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { recoverAutoCommand, recoverListCommand } from '../commands/recover.js';
import type { ProcessLookup } from '../../features/session-recovery/scan.js';
import { type Fixture, GONE, calls, captured, fixture, roots, savedEnv, sessionRow, startedSessions, useFake } from './recover-offers-fixture.js';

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

/** A team leader: its team state of the session, `active` as given. */
function teamState(f: Fixture, sid: string, active: boolean): void {
  const dir = join(f.omcRoot, 'state', 'sessions', sid);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'team-state.json'), JSON.stringify({ active, session_id: sid }));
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
});
