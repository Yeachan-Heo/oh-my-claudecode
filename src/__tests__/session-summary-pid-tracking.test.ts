import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claimSessionSummarySpawn } from '../hud/index.js';

const WINDOW_MS = 120_000;
const PID_MAX_MS = 15 * 60_000;
const DEAD_PID = 2147483647;

let stateDir: string;

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'hud-summary-claim-'));
});

afterEach(() => {
  rmSync(stateDir, { recursive: true, force: true });
});

/** Writes the stamp the HUD keeps for one session, so a test can set its age and child PID. */
function writeStamp(sessionId: string, at: number, pid: number): void {
  writeFileSync(join(stateDir, `session-summary-spawn-${sessionId}.json`), JSON.stringify({ at, pid }));
}

describe('claimSessionSummarySpawn', () => {
  it('claims a fresh session once and refuses a second claim inside the window', () => {
    expect(claimSessionSummarySpawn(stateDir, 'sess-a')).toBe(true);
    expect(claimSessionSummarySpawn(stateDir, 'sess-a')).toBe(false);
  });

  it('allows a claim after the window when the recorded child is gone', () => {
    writeStamp('sess-a', Date.now() - WINDOW_MS - 1_000, DEAD_PID);
    expect(claimSessionSummarySpawn(stateDir, 'sess-a')).toBe(true);
  });

  it('refuses a claim while the recorded child is alive and the stamp is younger than the PID limit', () => {
    writeStamp('sess-a', Date.now() - WINDOW_MS - 1_000, process.pid);
    expect(claimSessionSummarySpawn(stateDir, 'sess-a')).toBe(false);
  });

  it('ignores a live child PID once the stamp is older than the PID limit, so a reused PID cannot block forever', () => {
    writeStamp('sess-a', Date.now() - PID_MAX_MS - 1_000, process.pid);
    expect(claimSessionSummarySpawn(stateDir, 'sess-a')).toBe(true);
  });

  it('keeps one stamp per session, so a claim for another session in the same repo is not blocked', () => {
    expect(claimSessionSummarySpawn(stateDir, 'sess-a')).toBe(true);
    expect(claimSessionSummarySpawn(stateDir, 'sess-b')).toBe(true);
    expect(claimSessionSummarySpawn(stateDir, 'sess-a')).toBe(false);
    expect(claimSessionSummarySpawn(stateDir, 'sess-b')).toBe(false);
  });

  it('refuses a claim while a fresh stamp is truncated, so a write cut short does not start a second child', () => {
    writeFileSync(join(stateDir, 'session-summary-spawn-sess-a.json'), '{"at":16');
    expect(claimSessionSummarySpawn(stateDir, 'sess-a')).toBe(false);
  });

  it('allows a claim when a truncated stamp is older than the window by its mtime', () => {
    const stamp = join(stateDir, 'session-summary-spawn-sess-a.json');
    writeFileSync(stamp, '{"at":16');
    const old = new Date(Date.now() - WINDOW_MS - 1_000);
    utimesSync(stamp, old, old);
    expect(claimSessionSummarySpawn(stateDir, 'sess-a')).toBe(true);
  });
});
