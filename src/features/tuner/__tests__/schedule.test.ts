import type { SpawnOptions } from 'node:child_process';
import { Script } from 'node:vm';
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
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
  const calls: Array<{ command: string; args: string[]; options: SpawnOptions }> = [];
  const spawnFn = vi.fn((command: string, args: string[], options: SpawnOptions) => {
    calls.push({ command, args, options });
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
    const session = join(getOmcRoot(box.project), 'state', 'sessions', 'active-session');
    mkdirSync(session, { recursive: true });
    const file = join(session, 'replay.jsonl');
    writeFileSync(file, '{}\n');
    const active = new Date(NOW - 10 * 60 * 1000);
    utimesSync(file, active, active);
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

  it('starts a run when the other session was last active 31 minutes ago', () => {
    stateWithLastRun(NOW - 25 * HOUR);
    const session = join(getOmcRoot(box.project), 'state', 'sessions', 'idle-session');
    mkdirSync(session, { recursive: true });
    const file = join(session, 'replay.jsonl');
    writeFileSync(file, '{}\n');
    const idle = new Date(NOW - 31 * 60 * 1000);
    utimesSync(file, idle, idle);
    utimesSync(session, idle, idle);
    const { spawnFn } = fakeSpawn();

    expect(scheduleTunerRun({ directory: box.project, now: NOW, spawnFn })).toBe(true);
    expect(spawnFn).toHaveBeenCalledTimes(1);
  });

  it('the child source is valid JavaScript and runs runScheduledTuner on the project', () => {
    stateWithLastRun(NOW - 25 * HOUR);
    const { spawnFn, calls } = fakeSpawn();

    scheduleTunerRun({ directory: box.project, now: NOW, spawnFn });

    const source = calls[0].args[calls[0].args.indexOf('-e') + 1];
    expect(() => new Script(source)).not.toThrow();
    expect(source).toContain(`runScheduledTuner(${JSON.stringify(box.project)})`);
  });

  it('the child imports a runner file that exports runScheduledTuner', () => {
    stateWithLastRun(NOW - 25 * HOUR);
    const { spawnFn, calls } = fakeSpawn();

    scheduleTunerRun({ directory: box.project, now: NOW, spawnFn });

    const source = calls[0].args[calls[0].args.indexOf('-e') + 1];
    const runner = JSON.parse(/import\((".*?")\)/.exec(source)![1]) as string;
    expect(runner).toMatch(/\/run\.js$/);
    expect(readFileSync(new URL('../run.ts', import.meta.url), 'utf8')).toMatch(/export function runScheduledTuner\(/);
  });

  it('a start that fails leaves the last run as it was, so the next session start tries again', () => {
    stateWithLastRun(NOW - 25 * HOUR);
    const spawnFn = vi.fn((): never => {
      throw new Error('spawn failed');
    });

    expect(scheduleTunerRun({ directory: box.project, now: NOW, spawnFn })).toBe(false);
    expect(readTunerState(box.project).lastRunAt).toBe(NOW - 25 * HOUR);
  });

  it('starts nothing while a session of OMC wrote a file in the last 30 minutes, even when the session folder is old', () => {
    stateWithLastRun(NOW - 25 * HOUR);
    const sessions = join(getOmcRoot(box.project), 'state', 'sessions');
    const session = join(sessions, 'older-session');
    mkdirSync(session, { recursive: true });
    const file = join(session, 'replay.jsonl');
    writeFileSync(file, '{}\n');
    utimesSync(file, new Date(NOW - 10 * 60 * 1000), new Date(NOW - 10 * 60 * 1000));
    utimesSync(session, new Date(NOW - 3 * HOUR), new Date(NOW - 3 * HOUR));
    utimesSync(sessions, new Date(NOW - 3 * HOUR), new Date(NOW - 3 * HOUR));
    const { spawnFn } = fakeSpawn();

    expect(scheduleTunerRun({ directory: box.project, now: NOW, spawnFn })).toBe(false);
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it('does not count the session that starts the run as active', () => {
    stateWithLastRun(NOW - 25 * HOUR);
    const own = join(getOmcRoot(box.project), 'state', 'sessions', 'own-session');
    mkdirSync(own, { recursive: true });
    const { spawnFn } = fakeSpawn();

    expect(scheduleTunerRun({ directory: box.project, now: NOW, spawnFn, sessionId: 'own-session' })).toBe(true);
  });

  it('keeps the current-directory executable search off in the child on Windows', () => {
    stateWithLastRun(NOW - 25 * HOUR);
    const { spawnFn, calls } = fakeSpawn();
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      scheduleTunerRun({ directory: box.project, now: NOW, spawnFn });
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }

    expect(calls[0].options.env?.NoDefaultCurrentDirectoryInExePath).toBe('1');
  });
});
