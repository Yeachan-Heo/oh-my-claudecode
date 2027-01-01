import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type ProcessLookup, scanSessions } from '../../features/session-recovery/scan.js';

/**
 * Runs once, just before the state path of this mode is looked up for this session. Mode 'record' runs it just before the session record
 * is read, which is the first read of the age judgment.
 */
const race = vi.hoisted(() => ({ mode: '', sessionId: '', resume: null as ((path: string) => void) | null }));

vi.mock('../../lib/worktree-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/worktree-paths.js')>();
  return {
    ...actual,
    resolveSessionStatePaths: (...args: Parameters<typeof actual.resolveSessionStatePaths>) => {
      if (race.resume && args[0] === race.mode && args[1] === race.sessionId) {
        const resume = race.resume;
        race.resume = null;
        resume(actual.resolveSessionStatePaths(...args).sessionScoped);
      }
      return actual.resolveSessionStatePaths(...args);
    },
  };
});

vi.mock('../../features/session-recovery/offers.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../features/session-recovery/offers.js')>();
  return {
    ...actual,
    readSessionRecoverRecordStrict: (omcRoot: string, sessionId: string) => {
      if (race.resume && race.mode === 'record' && sessionId === race.sessionId) {
        const resume = race.resume;
        race.resume = null;
        resume(join(omcRoot, 'state', 'sessions', sessionId, 'recover.json'));
      }
      return actual.readSessionRecoverRecordStrict(omcRoot, sessionId);
    },
  };
});

import { recoverAutoCommand } from '../commands/recover.js';
import { type Fixture, captured, fixture, roots, savedEnv, sessionRow, startedSessions, useFake } from './recover-offers-fixture.js';

const BOOT = 2_000_000_000;
const alive: ProcessLookup = (pid) => (pid === 4343 ? { ppid: 1, start: 'HOST-4343', args: 'claude --resume late' } : null);

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  process.env.OMC_RECOVER = '1';
});

afterEach(() => {
  race.resume = null;
  process.env.PATH = savedEnv.PATH;
  process.env.OMC_FAKE_LOG = savedEnv.OMC_FAKE_LOG;
  process.env.OMC_RECOVER = savedEnv.OMC_RECOVER;
});

/** `late` is resumed by hand in another window when `auto` looks up its state path of `mode`. */
function lateResumesAt(mode: string) {
  const f = fixture();
  sessionRow(f, 'late', {}, BOOT - 3600);
  sessionRow(f, 'early', {}, BOOT - 3600 - 60 * 60);
  useFake(f);
  Object.assign(race, {
    mode,
    sessionId: 'late',
    resume: () => sessionRow(f, 'late', { hostPid: 4343, hostStart: 'HOST-4343', bootTime: BOOT }, BOOT + 60),
  });
  return f;
}

describe('omc recover auto while another window resumes the newest session', () => {
  it('keeps the cutoff it judged by when the resume comes after the activity was read', async () => {
    const f = lateResumesAt('team');
    const settings = { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: alive };
    for (let run = 0; run < 2; run += 1) {
      const auto = captured();
      await recoverAutoCommand(settings, auto.out);
      expect(race.resume).toBeNull();
      expect(auto.lines).toContainEqual(expect.stringContaining('early: skipped, stopped before the restart'));
    }
    expect(startedSessions(f)).toEqual([]);
  });

  it.each([
    ['right after its activity was read', BOOT + 60],
    ['but does nothing in it yet', BOOT - 3600],
  ])('still counts what the newest session did before the restart when the other window resumes it %s', async (_name, activity) => {
    // The team state of the newest session is looked up after both reads of its record, so the resume comes after them.
    const f = lateResumesAt('team');
    race.resume = () => sessionRow(f, 'late', { hostPid: 4343, hostStart: 'HOST-4343', bootTime: BOOT }, activity);
    const settings = { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: alive };
    for (let run = 0; run < 2; run += 1) {
      const auto = captured();
      await recoverAutoCommand(settings, auto.out);
      expect(race.resume).toBeNull();
      expect(auto.lines).toContainEqual(expect.stringContaining('early: skipped, stopped before the restart'));
    }
    expect(startedSessions(f)).toEqual([]);
  });

  it.each([
    ['cannot be read', (path: string) => {
      rmSync(path);
      mkdirSync(path);
    }],
    ['is not JSON', (path: string) => writeFileSync(path, '{')],
    ['is not a record', (path: string) => writeFileSync(path, '[]')],
    ['has a valid boot time', (path: string) => {
      const record = JSON.parse(readFileSync(path, 'utf-8')) as { bootTime: number };
      writeFileSync(path, JSON.stringify({ ...record, bootTime: String(record.bootTime) }));
    }],
  ])('resumes nothing when the record of the newest session %s any more', async (_name, damage) => {
    // The turn state of the newest session is looked up between the two reads of its record, and the damage goes to that record.
    const f = lateResumesAt('turn');
    const record = join(f.omcRoot, 'state', 'sessions', 'late', 'recover.json');
    race.resume = () => damage(record);
    const auto = captured();
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: BOOT, processInfo: alive }, auto.out)).toBe(1);
    expect(race.resume).toBeNull();
    expect(auto.lines).toContainEqual(expect.stringMatching(/^age cutoffs not available: .*; nothing resumed$/));
    expect(startedSessions(f)).toEqual([]);
  });

  it.each([
    ['session record', (f: Fixture) => join(f.omcRoot, 'state', 'sessions', 'late', 'recover.json')],
    ['mode state', (f: Fixture) => join(f.omcRoot, 'state', 'sessions', 'late', 'ralph-state.json')],
    ['turn state', (f: Fixture) => join(f.omcRoot, 'state', 'sessions', 'late', 'turn.json')],
    ['ledger of another project', (f: Fixture) => {
      const omcRoot = join(f.project, 'other', '.omc');
      mkdirSync(join(omcRoot, 'state', 'runs'), { recursive: true });
      appendFileSync(join(f.globalRoot, 'recover', 'projects.jsonl'), `${JSON.stringify({ projectRoot: join(f.project, 'other'), omcRoot })}\n`);
      return join(omcRoot, 'state', 'runs', 'ledger.jsonl');
    }],
  ])('resumes nothing when the scan cannot read the %s, and works again when it can', async (_name, pathOf) => {
    const f = fixture();
    sessionRow(f, 'late', {}, BOOT - 3600);
    sessionRow(f, 'early', {}, BOOT - 3600 - 60 * 60);
    useFake(f);
    const path = pathOf(f);
    const before = existsSync(path) ? readFileSync(path, 'utf-8') : undefined;
    rmSync(path, { force: true });
    symlinkSync(path, path);
    const settings = { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: alive };
    const blocked = captured();
    expect(await recoverAutoCommand(settings, blocked.out)).toBe(1);
    expect(blocked.lines[0]).toContain(`could not be read: ${path}: ELOOP`);
    expect(blocked.lines.at(-1)).toBe('the scan is not complete; nothing resumed');
    expect(startedSessions(f)).toEqual([]);
    expect(existsSync(join(f.globalRoot, 'recover', 'age-cutoffs.json'))).toBe(false);

    rmSync(path);
    if (before !== undefined) writeFileSync(path, before);
    const again = captured();
    await recoverAutoCommand(settings, again.out);
    expect(again.lines).toContainEqual(expect.stringContaining('early: skipped, stopped before the restart'));
    expect(startedSessions(f)).toHaveLength(1);
  });

  it.each([
    ['project index', (f: Fixture) => join(f.globalRoot, 'recover', 'projects.jsonl')],
    ['run ledger', (f: Fixture) => join(f.omcRoot, 'state', 'runs', 'ledger.jsonl')],
  ])('resumes nothing while the %s has a cut-off line, and still lists the other sessions', async (_name, pathOf) => {
    const f = fixture();
    sessionRow(f, 'early', {}, BOOT - 3600 - 60 * 60);
    useFake(f);
    const path = pathOf(f);
    const whole = readFileSync(path, 'utf-8');
    writeFileSync(path, `${whole}{"ts":"2026-12-16T08:0`);
    const settings = { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: alive };
    const blocked = captured();
    expect(await recoverAutoCommand(settings, blocked.out)).toBe(1);
    expect(blocked.lines).toEqual([`could not be read: ${path}: line 2 is not JSON`, 'the scan is not complete; nothing resumed']);
    expect(startedSessions(f)).toEqual([]);
    expect(existsSync(join(f.globalRoot, 'recover', 'age-cutoffs.json'))).toBe(false);
    expect(scanSessions(settings).candidates.map((candidate) => candidate.sessionId)).toEqual(['early']);

    writeFileSync(path, whole);
    await recoverAutoCommand(settings, captured().out);
    expect(startedSessions(f)).toHaveLength(1);
  });

  it.each([
    ['whose host cannot be checked', () => { throw new Error('ps failed'); }, true],
    ['whose pid another live Claude process has', () => ({ ppid: 1, start: 'NEW', args: 'claude' }), false],
  ] as Array<[string, () => ReturnType<ProcessLookup>, boolean]>)('counts the activity of a session %s, in this run and in a later one', async (_name, hostOf, reported) => {
    const f = fixture();
    sessionRow(f, 'late', { hostPid: 4343, hostStart: 'OTHER' }, BOOT - 3600);
    sessionRow(f, 'early', {}, BOOT - 3600 - 40 * 60);
    sessionRow(f, 'recent', {}, BOOT - 3600 - 20 * 60);
    useFake(f);
    const lookup: ProcessLookup = (pid) => (pid === 4343 ? hostOf() : null);
    const first = captured();
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: BOOT, processInfo: lookup }, first.out)).toBe(0);
    expect(first.lines.includes('late: host could not be read; not resumed')).toBe(reported);
    expect(first.lines).toContainEqual(expect.stringContaining('early: skipped, stopped before the restart'));
    expect(startedSessions(f)).toEqual(['omc-recover-recent']);

    // The newest session is gone from the next scan; its saved activity still keeps the older one out.
    rmSync(join(f.omcRoot, 'state', 'sessions', 'late', 'recover.json'));
    const second = captured();
    await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: BOOT, processInfo: () => null }, second.out);
    expect(second.lines).toContainEqual(expect.stringContaining('early: skipped, stopped before the restart'));
    expect(startedSessions(f)).not.toContain('omc-recover-early');
  });

  it.each([
    ['can no longer be read', (path: string) => {
      rmSync(path, { force: true });
      symlinkSync(path, path);
    }, 'ELOOP'],
    ['is no longer an object', (path: string) => writeFileSync(path, '[]'), 'is not a team state'],
    ['no longer says whether it is active', (path: string) => writeFileSync(path, '{"active":"true"}'), 'is not a team state'],
  ])('resumes nothing when the team state of a leader %s after the scan, and works again when it is whole', async (_name, damage, reason) => {
    const f = fixture();
    sessionRow(f, 'leader', {}, BOOT - 25 * 60 * 60);
    useFake(f);
    const state = join(f.omcRoot, 'state', 'sessions', 'leader', 'team-state.json');
    writeFileSync(state, JSON.stringify({ active: true }));
    // The host lookup runs after the scan read the mode states and before the age is judged.
    const breaking: ProcessLookup = () => {
      damage(state);
      return null;
    };
    const blocked = captured();
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: BOOT, processInfo: breaking }, blocked.out)).toBe(1);
    expect(blocked.lines.at(-1)).toMatch(/^age cutoffs not available: .*; nothing resumed$/);
    expect(blocked.lines.at(-1)).toContain(reason);
    expect(startedSessions(f)).toEqual([]);

    rmSync(state);
    writeFileSync(state, JSON.stringify({ active: true }));
    await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: BOOT, processInfo: () => null }, captured().out);
    expect(startedSessions(f)).toEqual(['omc-recover-leader']);
  });

  it.each(['transcript', 'turn state'])('resumes nothing when the time of the %s of the newest session cannot be read', async (which) => {
    const f = lateResumesAt('turn');
    // A link to itself exists but cannot be followed (ELOOP).
    race.resume = (turnState) => {
      const transcript = join(f.project, 'late.jsonl');
      const path = which === 'transcript' ? transcript : turnState;
      rmSync(transcript);
      symlinkSync(path, path);
    };
    const auto = captured();
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: BOOT, processInfo: alive }, auto.out)).toBe(1);
    expect(race.resume).toBeNull();
    expect(auto.lines).toContainEqual(expect.stringMatching(/^age cutoffs not available: ELOOP.*; nothing resumed$/));
    expect(startedSessions(f)).toEqual([]);
  });

  it('counts the activity from before the restart when the other window resumes the newest session before its record is read', async () => {
    const f = lateResumesAt('record');
    race.resume = () => sessionRow(f, 'late', { hostPid: 4343, hostStart: 'HOST-4343', bootTime: BOOT }, BOOT - 3600);
    const auto = captured();
    await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: BOOT, processInfo: alive }, auto.out);
    expect(race.resume).toBeNull();
    expect(auto.lines).toContainEqual(expect.stringContaining('early: skipped, stopped before the restart'));
    expect(startedSessions(f)).toEqual([]);
    const saved = (JSON.parse(readFileSync(join(f.globalRoot, 'recover', 'age-cutoffs.json'), 'utf-8')) as { cutoffs: Array<{ newest_ms: number }> }).cutoffs;
    expect(saved.map((entry) => entry.newest_ms)).toContain((BOOT - 3600) * 1000);
  });

  it('does not count the activity the other window writes after the restart, before its record is read', async () => {
    const f = lateResumesAt('record');
    race.resume = () => sessionRow(f, 'late', { hostPid: 4343, hostStart: 'HOST-4343', bootTime: BOOT }, BOOT + 60);
    await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: BOOT, processInfo: alive }, captured().out);
    expect(race.resume).toBeNull();
    const saved = (JSON.parse(readFileSync(join(f.globalRoot, 'recover', 'age-cutoffs.json'), 'utf-8')) as { cutoffs: Array<{ newest_ms: number }> }).cutoffs;
    expect(saved.filter((entry) => entry.newest_ms > (BOOT - 3600) * 1000)).toEqual([]);
  });

  it('does not save the activity of the resumed session as a cutoff of the earlier start', async () => {
    const f = lateResumesAt('turn');
    await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: BOOT, processInfo: alive }, captured().out);
    expect(race.resume).toBeNull();
    const path = join(f.globalRoot, 'recover', 'age-cutoffs.json');
    const saved = existsSync(path) ? (JSON.parse(readFileSync(path, 'utf-8')) as { cutoffs: Array<{ newest_ms: number }> }).cutoffs : [];
    expect(saved.filter((entry) => entry.newest_ms > (BOOT - 3600) * 1000)).toEqual([]);
  });
});
