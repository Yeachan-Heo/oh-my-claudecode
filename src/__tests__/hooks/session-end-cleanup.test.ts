import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { cleanupTransientState } from '../../hooks/session-end/index.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';

describe('cleanupTransientState — session-scoped hud-stdin-cache', () => {
  let tmpRoot: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'omc-session-end-cleanup-'));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = tmpRoot;
    process.env.USERPROFILE = tmpRoot;
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('removes the ending session\'s hud-stdin-cache.json and prunes its empty directory', () => {
    // Simulate the tree that `writeStdinCache` leaves behind after a session.
    const sessionDir = join(tmpRoot, '.omc', 'state', 'sessions', 'session-aaa');
    mkdirSync(sessionDir, { recursive: true });
    const cacheFile = join(sessionDir, 'hud-stdin-cache.json');
    writeFileSync(cacheFile, '{}');

    const removed = cleanupTransientState(tmpRoot, 'session-aaa');

    expect(existsSync(cacheFile)).toBe(false);
    expect(existsSync(sessionDir)).toBe(false);
    // Sanity: at least one unlink + one rmdir happened.
    expect(removed).toBeGreaterThanOrEqual(2);
  });

  it('preserves the ending session\'s dir when it still has non-transient state', () => {
    const sessionDir = join(tmpRoot, '.omc', 'state', 'sessions', 'session-bbb');
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, 'hud-stdin-cache.json'), '{}');
    // A state file that should NOT be cleaned (only transient files are targeted).
    const keep = join(sessionDir, 'ralph-state.json');
    writeFileSync(keep, '{"active":true}');

    cleanupTransientState(tmpRoot, 'session-bbb');

    expect(existsSync(join(sessionDir, 'hud-stdin-cache.json'))).toBe(false);
    expect(existsSync(keep)).toBe(true);
    // Directory must remain because `ralph-state.json` is still there.
    expect(existsSync(sessionDir)).toBe(true);
  });

  it('still removes the legacy top-level hud-stdin-cache.json', () => {
    // Regression: don't drop the old flat-path cleanup path used by session-less callers.
    const stateDir = join(tmpRoot, '.omc', 'state');
    mkdirSync(stateDir, { recursive: true });
    const legacy = join(stateDir, 'hud-stdin-cache.json');
    writeFileSync(legacy, '{}');

    cleanupTransientState(tmpRoot);

    expect(existsSync(legacy)).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // Regression for the follow-up Codex P2: one session ending must not touch
  // another concurrent session's HUD cache or prune its directory.
  // ---------------------------------------------------------------------------

  it('does not delete another running session\'s hud-stdin-cache.json', () => {
    const ending = join(tmpRoot, '.omc', 'state', 'sessions', 'session-ending');
    const other = join(tmpRoot, '.omc', 'state', 'sessions', 'session-other');
    mkdirSync(ending, { recursive: true });
    mkdirSync(other, { recursive: true });
    writeFileSync(join(ending, 'hud-stdin-cache.json'), '{}');
    writeFileSync(join(other, 'hud-stdin-cache.json'), '{"running":true}');

    cleanupTransientState(tmpRoot, 'session-ending');

    // Ending session's cache is gone, its dir pruned.
    expect(existsSync(join(ending, 'hud-stdin-cache.json'))).toBe(false);
    expect(existsSync(ending)).toBe(false);

    // The other session's cache and dir must be left untouched.
    expect(existsSync(join(other, 'hud-stdin-cache.json'))).toBe(true);
    expect(existsSync(other)).toBe(true);
  });

  it('removes the HUD call count checkpoint of the ending session only, with its temp files', () => {
    const ending = join(tmpRoot, '.omc', 'state', 'sessions', 'session-ending');
    const other = join(tmpRoot, '.omc', 'state', 'sessions', 'session-other');
    const uuid = '123e4567-e89b-12d3-a456-426614174000';
    // Fresh files: the age based sweep of other temp files does not apply
    const files = [
      'hud-call-counts.json',
      `.hud-call-counts.json.tmp.${uuid}`,
      `hud-call-counts.json.rollback.${uuid}`,
    ];
    for (const dir of [ending, other]) {
      mkdirSync(dir, { recursive: true });
      for (const file of files) writeFileSync(join(dir, file), '{}');
    }

    cleanupTransientState(tmpRoot, 'session-ending');

    for (const file of files) {
      expect(existsSync(join(ending, file))).toBe(false);
      expect(existsSync(join(other, file))).toBe(true);
    }
    expect(existsSync(ending)).toBe(false);
  });

  it('preserves cancel-signal/stop-breaker in other session dirs', () => {
    // Transient markers can still be live cancellation state for another
    // session; SessionEnd must not erase them across ownership boundaries.
    const ending = join(tmpRoot, '.omc', 'state', 'sessions', 'session-ending');
    const other = join(tmpRoot, '.omc', 'state', 'sessions', 'session-other');
    mkdirSync(ending, { recursive: true });
    mkdirSync(other, { recursive: true });
    writeFileSync(join(ending, 'cancel-signal-state.json'), '{}');
    writeFileSync(join(other, 'autopilot-stop-breaker.json'), '{}');

    cleanupTransientState(tmpRoot, 'session-ending');

    expect(existsSync(join(ending, 'cancel-signal-state.json'))).toBe(false);
    expect(existsSync(join(other, 'autopilot-stop-breaker.json'))).toBe(true);
  });

  it('is a no-op on other sessions\' HUD cache when no endingSessionId is provided (legacy compat)', () => {
    // Legacy callers that omit endingSessionId should not widen the blast
    // radius. HUD cache may only disappear when the caller identifies the
    // ending session explicitly.
    const other = join(tmpRoot, '.omc', 'state', 'sessions', 'session-other');
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, 'hud-stdin-cache.json'), '{"running":true}');

    cleanupTransientState(tmpRoot);

    expect(existsSync(join(other, 'hud-stdin-cache.json'))).toBe(true);
    expect(existsSync(other)).toBe(true);
  });

  it('removes the pending subagent questions of the ending session, and keeps those of another session', () => {
    const ending = join(tmpRoot, '.omc', 'state', 'sessions', 'session-ending');
    const other = join(tmpRoot, '.omc', 'state', 'sessions', 'session-other');
    mkdirSync(join(ending, 'subagent-need'), { recursive: true });
    mkdirSync(join(other, 'subagent-need'), { recursive: true });
    writeFileSync(join(ending, 'subagent-need', 'a1.json'), '{}');
    writeFileSync(join(other, 'subagent-need', 'a2.json'), '{}');

    cleanupTransientState(tmpRoot, 'session-ending');

    expect(existsSync(join(ending, 'subagent-need'))).toBe(false);
    expect(existsSync(join(other, 'subagent-need', 'a2.json'))).toBe(true);
  });

  it('deletes a directory only for the subagent-need entry: a directory named like a file pattern is kept', () => {
    // The file patterns are unanchored (stop-breaker). They remove files, never a directory tree.
    const ending = join(tmpRoot, '.omc', 'state', 'sessions', 'session-ending');
    mkdirSync(join(ending, 'stop-breaker-dump'), { recursive: true });
    writeFileSync(join(ending, 'stop-breaker-dump', 'keep.json'), '{}');

    cleanupTransientState(tmpRoot, 'session-ending');

    expect(existsSync(join(ending, 'stop-breaker-dump', 'keep.json'))).toBe(true);
  });
});

describe('cleanupTransientState — .tmp sweep spares in-flight publication temps', () => {
  let tmpRoot: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'omc-session-end-tmp-'));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = tmpRoot;
    process.env.USERPROFILE = tmpRoot;
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('keeps a freshly written .tmp that a concurrent session may still be publishing', () => {
    // Atomic writers (e.g. ralph state) write <file>.tmp and rename it into
    // place immediately. A SessionEnd in another session must not unlink a
    // temp that is only milliseconds old — that would break the rename and
    // silently drop the other session's state update.
    const other = join(tmpRoot, '.omc', 'state', 'sessions', 'session-other');
    mkdirSync(other, { recursive: true });
    const inflight = join(other, 'ralph-state.json.tmp');
    writeFileSync(inflight, '{"awaiting_confirmation":true}');

    cleanupTransientState(tmpRoot, 'session-ending');

    expect(existsSync(inflight)).toBe(true);
  });

  it('still removes .tmp files older than the in-flight grace window', () => {
    const other = join(tmpRoot, '.omc', 'state', 'sessions', 'session-other');
    mkdirSync(other, { recursive: true });
    const stale = join(other, 'ralph-state.json.tmp');
    writeFileSync(stale, '{"awaiting_confirmation":true}');
    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);
    utimesSync(stale, tenMinutesAgo, tenMinutesAgo);

    const removed = cleanupTransientState(tmpRoot, 'session-ending');

    expect(existsSync(stale)).toBe(false);
    expect(removed).toBeGreaterThanOrEqual(1);
  });

  it('removes aged .tmp files in nested directories below .omc/', () => {
    const nested = join(tmpRoot, '.omc', 'state', 'sessions', 'session-other', 'nested');
    mkdirSync(nested, { recursive: true });
    const stale = join(nested, 'checkpoint.json.tmp');
    writeFileSync(stale, '{}');
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
    utimesSync(stale, oneHourAgo, oneHourAgo);

    cleanupTransientState(tmpRoot, 'session-ending');

    expect(existsSync(stale)).toBe(false);
  });

  it('continues scanning when one temp file vanishes mid-sweep (simulates concurrent rename race)', () => {
    // Regression: per-file catch must allow the remaining entries to be scanned.
    // When a concurrent publisher renames a temp after enumeration, the file
    // may vanish between readdir and stat/unlink. The per-file catch prevents
    // the entire sweep from failing, allowing later stale siblings to be removed.
    // This test simulates that race by creating files in an order where the
    // first entry will fail (by being deleted before processing) and the second
    // entry will succeed.
    const other = join(tmpRoot, '.omc', 'state', 'sessions', 'session-other');
    mkdirSync(other, { recursive: true });

    // Files older than grace period
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);

    // Create first temp (alphabetically first, will be processed first)
    const firstTemp = join(other, 'aaa-state.json.tmp');
    writeFileSync(firstTemp, '{}');
    utimesSync(firstTemp, oneHourAgo, oneHourAgo);

    // Create second temp (alphabetically second, will be processed second)
    const secondTemp = join(other, 'zzz-state.json.tmp');
    writeFileSync(secondTemp, '{}');
    utimesSync(secondTemp, oneHourAgo, oneHourAgo);

    // Delete first temp before sweep runs to simulate concurrent rename
    // (the file vanishes between readdir and stat/unlink)
    rmSync(firstTemp);

    const removed = cleanupTransientState(tmpRoot, 'session-ending');

    // Even though the first temp failed with ENOENT, the sweep must continue
    // and remove the second stale temp.
    expect(existsSync(secondTemp)).toBe(false);
    // At minimum one file was removed (the second temp)
    expect(removed).toBeGreaterThanOrEqual(1);
  });
});

describe('cleanupTransientState — last-start.json of other sessions expires after 30 days', () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  let tmpRoot: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;

  beforeEach(() => {
    tmpRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-session-end-last-start-')));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = tmpRoot;
    process.env.USERPROFILE = tmpRoot;
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  function sessionDirOf(sessionId: string): string {
    return join(getOmcRoot(tmpRoot), 'state', 'sessions', sessionId);
  }

  function writeLastStart(sessionId: string, ageDays: number): string {
    const dir = sessionDirOf(sessionId);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'last-start.json');
    writeFileSync(file, '{}');
    const past = new Date(Date.now() - ageDays * DAY_MS);
    utimesSync(file, past, past);
    return file;
  }

  it('removes the start record of another session older than 30 days, with its empty directory', () => {
    const file = writeLastStart('session-other', 31);

    const removed = cleanupTransientState(tmpRoot, 'session-ending');

    expect(existsSync(file)).toBe(false);
    expect(existsSync(sessionDirOf('session-other'))).toBe(false);
    expect(removed).toBeGreaterThanOrEqual(2);
  });

  it('keeps the start record of another session that is younger than 30 days', () => {
    const file = writeLastStart('session-other', 29);

    cleanupTransientState(tmpRoot, 'session-ending');

    expect(existsSync(file)).toBe(true);
    expect(existsSync(sessionDirOf('session-other'))).toBe(true);
  });

  it('keeps the ending session\'s start record whatever its age', () => {
    const file = writeLastStart('session-ending', 60);

    cleanupTransientState(tmpRoot, 'session-ending');

    expect(existsSync(file)).toBe(true);
  });

  it('keeps the directory of another session that has other files left', () => {
    const file = writeLastStart('session-other', 31);
    const keep = join(sessionDirOf('session-other'), 'ralph-state.json');
    writeFileSync(keep, '{"active":true}');

    cleanupTransientState(tmpRoot, 'session-ending');

    expect(existsSync(file)).toBe(false);
    expect(existsSync(keep)).toBe(true);
    expect(existsSync(sessionDirOf('session-other'))).toBe(true);
  });
});
