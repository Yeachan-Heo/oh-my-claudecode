// Behaviour of scripts/lib/task-list-marks.mjs: the marks of a session kept beside its task lists (not inside the list directory of the
// session). Reads are empty when nothing is there, writes go through a lock and an atomic rename, a sweep removes marks idle for a week at
// most once an hour, and a claim is given to the first caller only. Every call is fail-open.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claimSubagentReminder, readMarks, updateMarks } from '../../scripts/lib/task-list-marks.mjs';

const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;

let dir: string;
let env: NodeJS.ProcessEnv;
const marksDir = () => join(dir, 'marks');
const marksFile = (sessionId: string) => join(marksDir(), `${sessionId}.json`);
const setMtime = (path: string, ms: number) => utimesSync(path, ms / 1000, ms / 1000);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'task-list-marks-'));
  env = { OMC_TASK_LIST_LOG_DIR: dir };
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('readMarks', () => {
  it('is empty when the session has no marks', () => {
    expect(readMarks('s1', env)).toEqual({});
  });

  it('is empty for an unsafe session id and touches nothing on disk', () => {
    expect(readMarks('../escape', env)).toEqual({});
    expect(existsSync(marksDir())).toBe(false);
  });

  it('is empty for a file that is not a JSON object', () => {
    mkdirSync(marksDir(), { recursive: true });
    writeFileSync(marksFile('s1'), '[1, 2]');
    expect(readMarks('s1', env)).toEqual({});
    writeFileSync(marksFile('s1'), '{not json');
    expect(readMarks('s1', env)).toEqual({});
  });
});

describe('updateMarks', () => {
  it('hands the saved marks to fn and stores what fn returns', () => {
    expect(updateMarks('s1', env, (marks) => ({ ...marks, stop: { updates: 1, count: 1 } }))).toBe(true);
    expect(updateMarks('s1', env, (marks) => ({ ...marks, stop: { ...marks.stop, count: marks.stop.count + 1 } }))).toBe(true);
    expect(readMarks('s1', env)).toEqual({ stop: { updates: 1, count: 2 } });
  });

  it('keeps the marks as they were and reports false when fn throws', () => {
    updateMarks('s1', env, () => ({ kept: true }));
    expect(updateMarks('s1', env, () => { throw new Error('boom'); })).toBe(false);
    expect(readMarks('s1', env)).toEqual({ kept: true });
  });

  it('refuses an unsafe session id and writes nothing', () => {
    expect(updateMarks('.hidden', env, () => ({ a: 1 }))).toBe(false);
    expect(existsSync(marksDir())).toBe(false);
  });

  it('reports false instead of throwing when the marks directory cannot be made', () => {
    const notADirectory = join(dir, 'a-file');
    writeFileSync(notADirectory, 'not a directory');
    expect(updateMarks('s1', { OMC_TASK_LIST_LOG_DIR: notADirectory }, () => ({ a: 1 }))).toBe(false);
  });

  it('reports false when fn returns something that is not JSON', () => {
    expect(updateMarks('s1', env, () => undefined as unknown as Record<string, unknown>)).toBe(false);
    expect(readMarks('s1', env)).toEqual({});
  });
});

describe('the sweep of idle marks', () => {
  it('removes marks idle for more than a week, and runs at most once an hour', () => {
    updateMarks('s1', env, () => ({ fresh: true })); // makes the directory and the sweep marker
    const old = join(marksDir(), 'gone.sub.agent');
    writeFileSync(old, '');
    setMtime(old, Date.now() - 8 * DAY_MS);

    updateMarks('s2', env, () => ({ other: true })); // the marker is fresh: no sweep
    expect(existsSync(old)).toBe(true);

    setMtime(join(marksDir(), '.sweep'), Date.now() - 2 * HOUR_MS);
    updateMarks('s2', env, () => ({ other: 2 }));
    expect(existsSync(old)).toBe(false);
    expect(readMarks('s1', env)).toEqual({ fresh: true });
    expect(readdirSync(marksDir()).filter((name) => statSync(join(marksDir(), name)).mtimeMs < Date.now() - DAY_MS)).toEqual([]);
  });
});

describe('claimSubagentReminder', () => {
  it('gives the claim of one subagent to the first caller only', () => {
    expect(claimSubagentReminder('s1', 'agent-a', env)).toBe(true);
    expect(claimSubagentReminder('s1', 'agent-a', env)).toBe(false);
    expect(claimSubagentReminder('s1', 'agent-b', env)).toBe(true);
    expect(readdirSync(marksDir()).filter((name) => name !== '.sweep').sort()).toEqual(['s1.sub.agent-a', 's1.sub.agent-b']);
  });

  it('keeps the claims of two sessions apart', () => {
    expect(claimSubagentReminder('s1', 'a', env)).toBe(true);
    expect(claimSubagentReminder('s2', 'a', env)).toBe(true);
  });

  it('refuses an unsafe session id or key', () => {
    expect(claimSubagentReminder('../s1', 'a', env)).toBe(false);
    expect(claimSubagentReminder('s1', '../a', env)).toBe(false);
    expect(claimSubagentReminder('s1', 'a.b', env)).toBe(false);
    expect(claimSubagentReminder('s1', '', env)).toBe(false);
  });
});
