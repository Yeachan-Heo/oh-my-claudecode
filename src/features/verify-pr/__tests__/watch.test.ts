import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireFileLockSync, releaseFileLockSync } from '../../../lib/file-lock.js';
import {
  completeHead,
  ensureWatchState,
  loadWatchState,
  OWNER_EXIT_CODE,
  pollWatchGate,
  releaseWatch,
  runWatchGate,
} from '../watch.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);

let stateDir: string;

beforeEach(() => {
  stateDir = join(mkdtempSync(join(tmpdir(), 'verify-watch-')), 'state');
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
    expect(pollWatchGate(stateDir, 7, open(C))).toBe(`resync ${C}`);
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
});
