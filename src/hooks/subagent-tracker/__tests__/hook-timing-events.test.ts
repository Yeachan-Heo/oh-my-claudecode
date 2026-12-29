import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { readHookTimingEvents } from '../hook-timing-events.js';

const at = (seconds: number) => new Date(Date.UTC(2026, 11, 26, 10, 0, seconds)).toISOString();

describe('readHookTimingEvents', () => {
  let logDir: string;
  let previousLogDir: string | undefined;

  const writeRows = (rows: unknown[]) => {
    writeFileSync(
      join(logDir, 'hook-timing.jsonl'),
      rows.map(row => (typeof row === 'string' ? row : JSON.stringify(row)) + '\n').join(''),
    );
  };

  beforeEach(() => {
    previousLogDir = process.env.OMC_JEV_LOG_DIR;
    logDir = mkdtempSync(join(tmpdir(), 'hook-timing-events-'));
    process.env.OMC_JEV_LOG_DIR = logDir;
  });

  afterEach(() => {
    if (previousLogDir === undefined) delete process.env.OMC_JEV_LOG_DIR;
    else process.env.OMC_JEV_LOG_DIR = previousLogDir;
    rmSync(logDir, { recursive: true, force: true });
  });

  it('returns the runs of one session, including runs that only carry an owner', () => {
    writeRows([
      { ts: at(0), hook: 'pre-tool-enforcer.mjs', ms: 120, session: 's1', owner: '100', code: 0 },
      { ts: at(1), hook: 'pre-tool-enforcer.mjs', ms: 180, session: 's1', owner: '100', code: 0 },
      { ts: at(2), hook: 'persistent-mode.mjs', ms: 300, owner: '100', code: 3 },
      { ts: at(3), hook: 'session-two-hook.mjs', ms: 40, session: 's2', owner: '200', code: 0 },
    ]);

    const s1 = readHookTimingEvents('s1');
    expect(s1.map(e => e.hook)).toEqual(['pre-tool-enforcer.mjs', 'pre-tool-enforcer.mjs', 'persistent-mode.mjs']);
    expect(s1.map(e => e.duration_ms)).toEqual([120, 180, 300]);
    expect(s1.every(e => e.event === 'hook_result' && e.agent === 'system')).toBe(true);

    const s2 = readHookTimingEvents('s2');
    expect(s2.map(e => e.hook)).toEqual(['session-two-hook.mjs']);
  });

  it('gives an owner-only run the nearest earlier session of its owner, else the nearest later one', () => {
    writeRows([
      { ts: at(0), hook: 'early.mjs', ms: 1, owner: '7' },
      { ts: at(1), hook: 'late-session.mjs', ms: 1, session: 'late', owner: '7' },
      { ts: at(2), hook: 'mid.mjs', ms: 1, owner: '7' },
      { ts: at(3), hook: 'other-session.mjs', ms: 1, session: 'other', owner: '7' },
      { ts: at(4), hook: 'after.mjs', ms: 1, owner: '7' },
      { ts: at(5), hook: 'no-owner.mjs', ms: 1 },
    ]);

    expect(readHookTimingEvents('late').map(e => e.hook)).toEqual(['early.mjs', 'late-session.mjs', 'mid.mjs']);
    expect(readHookTimingEvents('other').map(e => e.hook)).toEqual(['other-session.mjs', 'after.mjs']);
    expect(readHookTimingEvents('other').some(e => e.hook === 'no-owner.mjs')).toBe(false);
  });

  it('maps exit code 0 and 2 to success, other codes to failure, and no code to no success field', () => {
    writeRows([
      { ts: at(0), hook: 'ok.mjs', ms: 1, session: 's1', code: 0 },
      { ts: at(1), hook: 'block.mjs', ms: 1, session: 's1', code: 2 },
      { ts: at(2), hook: 'fail.mjs', ms: 1, session: 's1', code: 3 },
      { ts: at(3), hook: 'no-code.mjs', ms: 1, session: 's1' },
    ]);

    const events = readHookTimingEvents('s1');
    expect(events.map(e => e.success)).toEqual([true, true, false, undefined]);
    expect('success' in events[3]).toBe(false);
  });

  it('counts t from the epoch, or from the first run without one, and never below zero', () => {
    writeRows([
      { ts: at(0), hook: 'a.mjs', ms: 1, session: 's1' },
      { ts: at(2), hook: 'b.mjs', ms: 1, session: 's1' },
    ]);
    const base = Date.UTC(2026, 11, 26, 10, 0, 0);

    expect(readHookTimingEvents('s1').map(e => e.t)).toEqual([0, 2]);
    expect(readHookTimingEvents('s1', base - 1000).map(e => e.t)).toEqual([1, 3]);
    expect(readHookTimingEvents('s1', base + 500).map(e => e.t)).toEqual([0, 1.5]);
  });

  it('skips lines it cannot read and rows without a valid ts, hook or ms', () => {
    writeRows([
      'not json',
      { ts: 'not a date', hook: 'bad-ts.mjs', ms: 1, session: 's1' },
      { ts: at(0), hook: 'no-ms.mjs', session: 's1' },
      { ts: at(1), hook: 'valid.mjs', ms: 5, session: 's1' },
    ]);

    expect(readHookTimingEvents('s1').map(e => e.hook)).toEqual(['valid.mjs']);
  });

  it('reads only the last 5 MB of the file and drops the partial line at its start', () => {
    writeFileSync(join(logDir, 'hook-timing.jsonl'), [
      JSON.stringify({ ts: at(0), hook: 'early.mjs', ms: 1, session: 's1' }),
      'x'.repeat(5 * 1024 * 1024 + 1000),
      JSON.stringify({ ts: at(5), hook: 'late.mjs', ms: 1, session: 's1' }),
    ].join('\n') + '\n');

    expect(readHookTimingEvents('s1').map(e => e.hook)).toEqual(['late.mjs']);
  });

  it('returns nothing when there is no hook timing file', () => {
    expect(readHookTimingEvents('s1')).toEqual([]);
  });
});
