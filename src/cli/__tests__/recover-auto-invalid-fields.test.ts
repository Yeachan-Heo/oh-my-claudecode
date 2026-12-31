// Files that are JSON but have a wrong field: `auto` must not judge the other sessions of the start without the session they hide.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { recoverIndexPath } from '../../../scripts/lib/session-recover.mjs';
import { recoverAutoCommand } from '../commands/recover.js';
import { type Fixture, GONE, captured, fixture, roots, savedEnv, sessionRow, startedSessions, useFake } from './recover-offers-fixture.js';

const BOOT = 2_000_000_000;

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  process.env.OMC_RECOVER = '1';
});

afterEach(() => {
  process.env.PATH = savedEnv.PATH;
  process.env.OMC_FAKE_LOG = savedEnv.OMC_FAKE_LOG;
  process.env.OMC_RECOVER = savedEnv.OMC_RECOVER;
});

/** Two sessions of one start: `early` is too old beside `late`. `record` changes the record of `late`. */
function twoSessions(record: Record<string, unknown> = {}): Fixture {
  const f = fixture();
  sessionRow(f, 'early', {}, BOOT - 2 * 3600);
  sessionRow(f, 'late', record, BOOT - 3600);
  useFake(f);
  return f;
}

async function expectNothingResumed(f: Fixture, problem: string): Promise<void> {
  const auto = captured();
  expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE }, auto.out)).toBe(1);
  expect(auto.lines).toEqual([expect.stringContaining(problem), 'the scan is not complete; nothing resumed']);
  expect(startedSessions(f)).toEqual([]);
  expect(existsSync(join(f.globalRoot, 'recover', 'age-cutoffs.json'))).toBe(false);
}

/** Changes the last row of a JSONL file: that of `late` in the ledger. */
function changeLastRow(path: string, change: Record<string, unknown>): void {
  const rows = readFileSync(path, 'utf-8').trimEnd().split('\n');
  rows.push(JSON.stringify({ ...(JSON.parse(rows.pop()!) as Record<string, unknown>), ...change }));
  writeFileSync(path, `${rows.join('\n')}\n`);
}

describe('omc recover auto with a wrong field in a valid JSON file', () => {
  it.each([
    ['hostPid', '4242', 'hostPid has the wrong type'],
    ['hostPid', 0, 'hostPid has the wrong type'],
    ['hostStart', 5, 'hostStart has the wrong type'],
    ['hostStart', null, 'only one of hostPid and hostStart is set'],
    ['bootTime', '1000', 'bootTime has the wrong type'],
    ['machineId', 7, 'machineId has the wrong type'],
    ['hostUnreadable', 'yes', 'hostUnreadable has the wrong type'],
    ['transcript_path', 7, 'transcript_path has the wrong type'],
  ])('resumes nothing when the newest session record has %s %j', async (field, value, problem) => {
    const f = twoSessions({ [field]: value });
    await expectNothingResumed(f, `${join(f.omcRoot, 'state', 'sessions', 'late', 'recover.json')}: not a valid record: ${problem}`);
  });

  it.each([
    [{ run: 42 }, 'run is not a mode name'],
    [{ sessionId: 42 }, 'sessionId is not a session ID'],
    [{ sessionId: 'late?' }, 'sessionId is not a session ID'],
    [{ event: 1 }, 'event is not start or end'],
  ])('resumes nothing when the ledger row of the newest session has %j', async (change, problem) => {
    const f = twoSessions();
    const ledger = join(f.omcRoot, 'state', 'runs', 'ledger.jsonl');
    changeLastRow(ledger, change);
    await expectNothingResumed(f, `${ledger}: line 2 is not valid: ${problem}`);
  });

  it('resumes nothing when the turn state of a session is neither started nor ended', async () => {
    const f = twoSessions();
    const turn = join(f.omcRoot, 'state', 'sessions', 'late', 'turn.json');
    writeFileSync(turn, JSON.stringify({ state: 'start' }));
    await expectNothingResumed(f, `${turn}: not a valid state: state is not started or ended`);
  });

  it('resumes nothing when a row of the project index names no state root', async () => {
    const f = twoSessions();
    const index = recoverIndexPath(f.globalRoot);
    const lines = readFileSync(index, 'utf-8').trimEnd().split('\n').length;
    writeFileSync(index, `${readFileSync(index, 'utf-8').trimEnd()}\n${JSON.stringify({ projectRoot: f.project, omcRoot: 5 })}\n`);
    await expectNothingResumed(f, `${index}: line ${lines + 1} is not valid: omcRoot is not a string`);
  });

  it('accepts a ledger row without a session', async () => {
    const f = twoSessions();
    const ledger = join(f.omcRoot, 'state', 'runs', 'ledger.jsonl');
    writeFileSync(ledger, `${readFileSync(ledger, 'utf-8')}${JSON.stringify({ ts: '2026-12-16T08:00:00Z', run: 'ralph', event: 'start' })}\n`);
    expect(await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: BOOT, processInfo: GONE }, captured().out)).toBe(0);
    expect(startedSessions(f)).toEqual(['omc-recover-late']);
  });
});
