import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { acquireFileLockSync, lockPathFor, releaseFileLockSync } from '../../../lib/file-lock.js';
import {
  completeHead,
  ensureWatchState,
  loadWatchState,
  OWNER_EXIT_CODE,
  pollWatchGate,
  registerRound,
  releaseWatch,
  restartWatch,
  runWatchGate,
  WATCH_FAILED_EXIT_CODE,
  WATCH_MAX_FAILURES,
  type PrFacts,
} from '../watch.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);

let stateDir: string;

beforeEach(() => {
  stateDir = join(mkdtempSync(join(homedir(), 'verify-watch-test-')), 'state');
});

afterEach(() => {
  rmSync(join(stateDir, '..'), { recursive: true, force: true });
});

const open = (head: string) => ({ state: 'OPEN', headRefOid: head });

describe('verify-pr watch gate', () => {
  it('prints resync for a new head once, then stays silent while the same head is polled', () => {
    ensureWatchState(stateDir, 7);
    expect(pollWatchGate(stateDir, 7, open(A))).toBe(`resync ${A}`);
    expect(pollWatchGate(stateDir, 7, open(A))).toBeUndefined();
  });

  it('defers a head that moves during a round, then resyncs it after complete', () => {
    ensureWatchState(stateDir, 7);
    expect(pollWatchGate(stateDir, 7, open(A))).toBe(`resync ${A}`);
    expect(pollWatchGate(stateDir, 7, open(B))).toBeUndefined();
    expect(loadWatchState(stateDir, 7)?.deferredHeads).toEqual([B]);
    completeHead(stateDir, 7, A);
    expect(pollWatchGate(stateDir, 7, open(B))).toBe(`resync ${B}`);
  });

  it('stops on a merged or closed PR', () => {
    ensureWatchState(stateDir, 7);
    expect(pollWatchGate(stateDir, 7, { state: 'MERGED', headRefOid: A })).toBe('stop merged');
    expect(pollWatchGate(stateDir, 7, { state: 'CLOSED', headRefOid: A })).toBe('stop closed');
  });

  it('gives an in-flight head back on release so the next poll resyncs it', () => {
    ensureWatchState(stateDir, 7);
    pollWatchGate(stateDir, 7, open(A));
    releaseWatch(stateDir, 7);
    expect(pollWatchGate(stateDir, 7, open(A))).toBe(`resync ${A}`);
  });

  it('forgets verified heads only with reset-cursor', () => {
    ensureWatchState(stateDir, 7);
    pollWatchGate(stateDir, 7, open(A));
    completeHead(stateDir, 7, A);
    releaseWatch(stateDir, 7);
    expect(pollWatchGate(stateDir, 7, open(A))).toBeUndefined();
    releaseWatch(stateDir, 7, { resetCursor: true });
    expect(pollWatchGate(stateDir, 7, open(A))).toBe(`resync ${A}`);
  });

  it('keeps a poll of a head silent after the round for that head is registered', () => {
    ensureWatchState(stateDir, 7);
    expect(registerRound(stateDir, 7, A).inFlightHeads).toEqual([A]);
    expect(pollWatchGate(stateDir, 7, open(A))).toBeUndefined();
  });

  it('defers a head that moves during a registered round, then resyncs it after complete', () => {
    registerRound(stateDir, 7, A);
    expect(pollWatchGate(stateDir, 7, open(B))).toBeUndefined();
    expect(loadWatchState(stateDir, 7)?.deferredHeads).toEqual([B]);
    completeHead(stateDir, 7, A);
    expect(pollWatchGate(stateDir, 7, open(B))).toBe(`resync ${B}`);
  });

  it('a round registered for a new head replaces the head still in flight, so the next head is printed after complete', () => {
    ensureWatchState(stateDir, 7);
    expect(pollWatchGate(stateDir, 7, open(A))).toBe(`resync ${A}`);
    expect(registerRound(stateDir, 7, B).inFlightHeads).toEqual([B]);
    completeHead(stateDir, 7, B);
    expect(pollWatchGate(stateDir, 7, open(C))).toBe(`resync ${C}`);
  });

  it('restartWatch clears the in-flight and deferred heads and keeps the verified ones', () => {
    registerRound(stateDir, 7, B);
    completeHead(stateDir, 7, B);
    registerRound(stateDir, 7, A);
    expect(pollWatchGate(stateDir, 7, open(C))).toBeUndefined();
    expect(loadWatchState(stateDir, 7)?.deferredHeads).toEqual([C]);
    const restarted = restartWatch(stateDir, 7);
    expect(restarted).toMatchObject({ inFlightHeads: [], deferredHeads: [], verifiedHeads: [B] });
    expect(pollWatchGate(stateDir, 7, open(C))).toBe(`resync ${C}`);
    expect(pollWatchGate(stateDir, 7, open(B))).toBeUndefined();
  });

  it('refuses a second gate for the same PR with exit code 3', async () => {
    ensureWatchState(stateDir, 7);
    const owner = acquireFileLockSync(join(stateDir, '7.owner.json'));
    expect(owner).not.toBeNull();
    const lines: string[] = [];
    try {
      const code = await runWatchGate({ stateDir, pr: 7, repo: 'octo/repo', once: true, readFacts: () => open(A), print: (line) => lines.push(line) });
      expect(code).toBe(OWNER_EXIT_CODE);
      expect(lines).toEqual([]);
    } finally {
      releaseFileLockSync(owner!);
    }
  });

  it('keeps the gate running through one failed poll and stops on the next merged PR', async () => {
    const lines: string[] = [];
    let calls = 0;
    const code = await runWatchGate({
      stateDir,
      pr: 7,
      repo: 'octo/repo',
      intervalMs: 0,
      readFacts: () => {
        calls += 1;
        if (calls === 1) throw new Error('gh: connection reset');
        return { state: 'MERGED', headRefOid: A };
      },
      print: (line) => lines.push(line),
    });
    expect(code).toBe(0);
    expect(calls).toBe(2);
    expect(lines).toEqual(['stop merged']);
  });

  it('gives up with its own exit code after consecutive poll failures', async () => {
    const code = await runWatchGate({
      stateDir,
      pr: 7,
      repo: 'octo/repo',
      intervalMs: 0,
      readFacts: () => {
        throw new Error('gh: rate limited');
      },
      print: () => undefined,
    });
    expect(code).toBe(WATCH_FAILED_EXIT_CODE);
  });

  it('waits briefly for a state lock that another process holds', async () => {
    ensureWatchState(stateDir, 7);
    const lock = lockPathFor(join(stateDir, '7.json'));
    const holder = spawn(process.execPath, ['-e', `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(lock)}, '{}', { flag: 'wx' }); console.log('held'); setTimeout(() => fs.unlinkSync(${JSON.stringify(lock)}), 300);`]);
    await new Promise<void>((resolve) => holder.stdout.once('data', () => resolve()));
    expect(registerRound(stateDir, 7).seq).toBe(1);
    await new Promise<void>((resolve) => holder.once('exit', () => resolve()));
  });

  it('polls once with --once and prints the resync line', async () => {
    const lines: string[] = [];
    const code = await runWatchGate({ stateDir, pr: 7, repo: 'octo/repo', once: true, readFacts: () => open(A), print: (line) => lines.push(line) });
    expect(code).toBe(0);
    expect(lines).toEqual([`resync ${A}`]);
  });

  it('refuses a state body made only of identity keys', () => {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, '5.json'), JSON.stringify({ pr: 5 }));
    expect(() => loadWatchState(stateDir, 5)).toThrow(/invalid shape/);
  });

  it('gives up after exactly WATCH_MAX_FAILURES failed polls in a row, with a stop line on stdout', async () => {
    const lines: string[] = [];
    let calls = 0;
    const code = await runWatchGate({
      stateDir,
      pr: 7,
      repo: 'octo/repo',
      intervalMs: 0,
      readFacts: () => {
        calls += 1;
        throw new Error('gh: rate limited');
      },
      print: (line) => lines.push(line),
    });
    expect(code).toBe(WATCH_FAILED_EXIT_CODE);
    expect(calls).toBe(WATCH_MAX_FAILURES);
    expect(lines[lines.length - 1]).toMatch(/^stop failed/);
  });

  it('starts the failure count again after a good poll', async () => {
    const lines: string[] = [];
    const fail = 'fail';
    const script: Array<typeof fail | PrFacts> = [
      ...Array<typeof fail>(WATCH_MAX_FAILURES - 1).fill(fail),
      open(A),
      ...Array<typeof fail>(WATCH_MAX_FAILURES - 1).fill(fail),
      { state: 'MERGED', headRefOid: A },
    ];
    let calls = 0;
    const code = await runWatchGate({
      stateDir,
      pr: 7,
      repo: 'octo/repo',
      intervalMs: 0,
      readFacts: () => {
        const step = script[calls];
        calls += 1;
        if (step === fail) throw new Error('gh: connection reset');
        return step;
      },
      print: (line) => lines.push(line),
    });
    expect(code).toBe(0);
    expect(calls).toBe(script.length);
    expect(lines).toEqual([`resync ${A}`, 'stop merged']);
  });

  it('exits at once with WATCH_FAILED_EXIT_CODE when a --once poll fails', async () => {
    let calls = 0;
    const code = await runWatchGate({
      stateDir,
      pr: 7,
      repo: 'octo/repo',
      once: true,
      readFacts: () => {
        calls += 1;
        throw new Error('gh: rate limited');
      },
      print: () => undefined,
    });
    expect(code).toBe(WATCH_FAILED_EXIT_CODE);
    expect(calls).toBe(1);
  });

  it('gives up at once on a state file of the wrong shape instead of retrying it', async () => {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, '7.json'), JSON.stringify({ pr: 7 }));
    const lines: string[] = [];
    let calls = 0;
    const code = await runWatchGate({
      stateDir,
      pr: 7,
      repo: 'octo/repo',
      intervalMs: 0,
      readFacts: () => {
        calls += 1;
        return open(A);
      },
      print: (line) => lines.push(line),
    });
    expect(code).toBe(WATCH_FAILED_EXIT_CODE);
    expect(calls).toBe(1);
    expect(lines[lines.length - 1]).toMatch(/^stop failed.*invalid shape/);
  });
});
