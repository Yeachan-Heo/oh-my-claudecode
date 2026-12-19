import { mkdirSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { scheduleTunerRun } from '../schedule.js';
import { readTunerState, setTunerMode, writeTunerState, type TunerState } from '../state.js';
import { HOUR, sandbox, type Sandbox } from './helpers.js';

const NOW = Date.parse('2026-12-18T12:00:00.000Z');

let box: Sandbox & { restore: () => void };

beforeEach(() => {
  box = sandbox();
});

afterEach(() => {
  box.restore();
});

function fakeSpawn() {
  const calls: Array<{ command: string; args: string[] }> = [];
  const spawnFn = vi.fn((command: string, args: string[]) => {
    calls.push({ command, args });
    return { on: () => undefined, unref: () => undefined };
  });
  return { spawnFn, calls };
}

function stateWithLastRun(lastRunAt: number | undefined): void {
  setTunerMode(box.project, 'on');
  const state: TunerState = { ...readTunerState(box.project), lastRunAt };
  writeTunerState(box.project, state);
}

describe('scheduled tuner run', () => {
  it('starts one background process when the tuner is on, the last run is over 24 hours old and no session was active for 30 minutes', () => {
    stateWithLastRun(NOW - 25 * HOUR);
    const { spawnFn, calls } = fakeSpawn();

    const started = scheduleTunerRun({ directory: box.project, now: NOW, spawnFn });

    expect(started).toBe(true);
    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(calls[0].command).toBe(process.execPath);
    expect(calls[0].args.join(' ')).toContain('runScheduledTuner');
    expect(readTunerState(box.project).lastRunAt).toBe(NOW);
  });

  it('starts nothing when the last run is one hour old', () => {
    stateWithLastRun(NOW - HOUR);
    const { spawnFn } = fakeSpawn();

    expect(scheduleTunerRun({ directory: box.project, now: NOW, spawnFn })).toBe(false);
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it('starts nothing while a session of OMC was active in the last 30 minutes', () => {
    stateWithLastRun(NOW - 25 * HOUR);
    const sessions = join(getOmcRoot(box.project), 'state', 'sessions');
    mkdirSync(sessions, { recursive: true });
    const active = new Date(NOW - 10 * 60 * 1000);
    utimesSync(sessions, active, active);
    const { spawnFn } = fakeSpawn();

    expect(scheduleTunerRun({ directory: box.project, now: NOW, spawnFn })).toBe(false);
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it('starts nothing while the tuner is off', () => {
    stateWithLastRun(NOW - 25 * HOUR);
    setTunerMode(box.project, 'off');
    const { spawnFn } = fakeSpawn();

    expect(scheduleTunerRun({ directory: box.project, now: NOW, spawnFn })).toBe(false);
    expect(spawnFn).not.toHaveBeenCalled();
  });
});
