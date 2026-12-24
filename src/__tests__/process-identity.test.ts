import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { once } from 'events';
import { tmpdir } from 'os';
import { join } from 'path';
// @ts-expect-error Local helper module is JavaScript, loaded directly by the tests.
import { ownsPid, startTimeOf } from '../../scripts/lib/browser-session.mjs';
// @ts-expect-error Local helper module is JavaScript, loaded directly by the tests.
import { compareStartIdentity } from '../../scripts/lib/state-lock.mjs';
import { acquireSlot, freeSlots, listLiveRuns, revokeGrant } from '../../scripts/lib/remote-runs.mjs';

// This file runs on Windows too (test-windows in ci.yml): it reads no /proc and sends no POSIX-only signal.
const UNKNOWN_HOOK = 'OMC_TEST_EMERGENCY_PROCESS_START_UNKNOWN_PID';
const SLOW = 60_000;

describe('start identity of a pid', () => {
  it('reads a start identity for this process, and the same process matches it', () => {
    const identity = startTimeOf(process.pid);
    expect(identity).toEqual(expect.any(String));
    expect(identity).not.toBe('');
    expect(ownsPid(process.pid, identity)).toBe(true);
    expect(compareStartIdentity(process.pid, identity)).toBe('same');
  }, SLOW);

  it('tells a different recorded identity apart: that pid belongs to another process', () => {
    expect(compareStartIdentity(process.pid, 'an-identity-of-no-process')).toBe('other');
    expect(ownsPid(process.pid, 'an-identity-of-no-process')).toBe(false);
  }, SLOW);

  it('reports an identity that cannot be read as unknown: not owned, and not taken for another process either', () => {
    const identity = startTimeOf(process.pid);
    process.env[UNKNOWN_HOOK] = String(process.pid);
    try {
      expect(startTimeOf(process.pid)).toBeNull();
      expect(compareStartIdentity(process.pid, identity)).toBe('unknown');
      expect(ownsPid(process.pid, identity)).toBe(false);
    } finally {
      delete process.env[UNKNOWN_HOOK];
    }
  }, SLOW);

  it('reports a record without a start identity as unknown', () => {
    expect(compareStartIdentity(process.pid, undefined)).toBe('unknown');
    expect(compareStartIdentity(process.pid, '')).toBe('unknown');
    expect(ownsPid(process.pid, undefined)).toBe(false);
  }, SLOW);
});

describe('run slots of a live and a dead pid', () => {
  let home: string;
  let previousHome: string | undefined;
  let run: ChildProcess | undefined;

  const spawnRun = (): ChildProcess => {
    run = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    return run;
  };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'omc-identity-'));
    previousHome = process.env.OMC_HOME;
    process.env.OMC_HOME = home;
  });

  afterEach(() => {
    run?.kill();
    run = undefined;
    delete process.env[UNKNOWN_HOOK];
    if (previousHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('holds the slot of a live run, and frees the slot of a dead one', () => {
    const live = spawnRun();
    const liveSlot = acquireSlot('ops', { pid: live.pid, id: 'live', started: new Date().toISOString(), workspace: home });
    expect(liveSlot).toBeDefined();
    expect(listLiveRuns('ops').map((item) => item.id)).toEqual(['live']);

    const deadSlot = join(home, 'remote-runs', 'ops', 'slot-1.json');
    writeFileSync(deadSlot, JSON.stringify({ pid: 999_999_999, pidStart: 'gone', id: 'dead', started: new Date().toISOString(), workspace: home }));
    expect(freeSlots('ops')).toBe(15);
    expect(acquireSlot('ops', { pid: process.pid, id: 'next', started: new Date().toISOString(), workspace: home })).toBe(deadSlot);
  }, SLOW);

  it('revoke signals a run whose identity still matches, and frees its slot once it has exited', async () => {
    const live = spawnRun();
    acquireSlot('ops', { pid: live.pid, id: 'live', started: new Date().toISOString(), workspace: home });
    const exited = once(live, 'exit');
    expect(revokeGrant('ops')).toEqual({ stopped: 1, unstopped: [] });
    await exited;
    expect(freeSlots('ops')).toBe(16);
  }, SLOW);

  it('keeps the slot of a run whose identity cannot be read, and revoke reports its pid without signalling it', () => {
    const live = spawnRun();
    acquireSlot('ops', { pid: live.pid, id: 'unreadable', started: new Date().toISOString(), workspace: home });
    process.env[UNKNOWN_HOOK] = String(live.pid);
    expect(freeSlots('ops')).toBe(15);
    expect(revokeGrant('ops')).toEqual({
      stopped: 0,
      unstopped: [{ pid: live.pid, id: 'unreadable', reason: expect.stringContaining('cannot be read') }],
    });
    expect(run?.exitCode).toBeNull();
  }, SLOW);

  it('refuses to start a run whose own start identity cannot be read, and takes no slot', () => {
    process.env[UNKNOWN_HOOK] = String(process.pid);
    expect(() => acquireSlot('ops', { pid: process.pid, id: 'own', started: new Date().toISOString(), workspace: home })).toThrow(
      /start identity/,
    );
    expect(freeSlots('ops')).toBe(16);
  }, SLOW);
});
