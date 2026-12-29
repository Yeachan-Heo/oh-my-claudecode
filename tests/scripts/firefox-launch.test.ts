/**
 * The Firefox launch checks of the native driver: isSnapFirefox (scripts/lib/browser-detect.mjs), and the running-Firefox
 * check and the data dir of a session (scripts/lib/firefox-sessions.mjs).
 *
 * HOME is a temporary folder, so the profiles and their state never touch the real ~/.omc.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isSnapFirefox } from '../../scripts/lib/browser-detect.mjs';
import { firefoxRunning } from '../../scripts/lib/firefox-running.mjs';
import { openFirefoxSession } from '../../scripts/lib/firefox-sessions.mjs';

// Cases that make symbolic links: creating one needs a privilege on Windows.
const LINKS = process.platform !== 'win32';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-firefox-launch-'));
  vi.stubEnv('HOME', join(root, 'home'));
  mkdirSync(join(root, 'home'), { recursive: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** A new folder under the temporary root, so cases never see each other's files. */
function sandbox(): string {
  return mkdtempSync(join(root, 'case-'));
}

function file(path: string, text = '', executable = false): string {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, executable ? 0o755 : 0o644);
  return path;
}

/** The pid of a process that has exited: no process holds it now. */
function deadPid(): number {
  return spawnSync(process.execPath, ['-e', '']).pid;
}

describe('isSnapFirefox', () => {
  it.skipIf(!LINKS)('reads a link straight into /snap/bin/firefox as Snap', () => {
    const dir = sandbox();
    symlinkSync('/snap/bin/firefox', join(dir, 'firefox'));
    expect(isSnapFirefox(join(dir, 'firefox'))).toBe(true);
  });

  it.skipIf(!LINKS)('reads a chain of links one link at a time: a relative link to a link into /snap is Snap', () => {
    const dir = sandbox();
    mkdirSync(join(dir, 'bin'));
    mkdirSync(join(dir, 'opt'));
    symlinkSync('/snap/bin/firefox', join(dir, 'opt', 'firefox-entry'));
    symlinkSync('../opt/firefox-entry', join(dir, 'bin', 'firefox'));
    expect(isSnapFirefox(join(dir, 'bin', 'firefox'))).toBe(true);
  });

  it.skipIf(!LINKS)('does not take a link to a real Firefox binary for Snap', () => {
    const dir = sandbox();
    const binary = file(join(dir, 'usr', 'lib', 'firefox', 'firefox'), 'x'.repeat(8192), true);
    symlinkSync(binary, join(dir, 'firefox'));
    expect(isSnapFirefox(join(dir, 'firefox'))).toBe(false);
  });

  it('reads a script that starts Snap Firefox as Snap, through exec or snap run', () => {
    const dir = sandbox();
    const exec = file(join(dir, 'exec'), '#!/bin/sh\nexec /snap/bin/firefox "$@"\n', true);
    const run = file(join(dir, 'run'), '#!/bin/sh\nsnap run firefox "$@"\n', true);
    expect(isSnapFirefox(exec)).toBe(true);
    expect(isSnapFirefox(run)).toBe(true);
  });

  it('does not take a snap path in a comment of a launcher script for Snap', () => {
    const dir = sandbox();
    const script = file(
      join(dir, 'firefox'),
      '#!/bin/sh\n# Snap builds start with: exec /snap/bin/firefox, or snap run firefox\nexec /usr/lib/firefox/firefox "$@"\n',
      true,
    );
    expect(isSnapFirefox(script)).toBe(false);
  });

  it('does not take a snap path after a trailing comment for Snap', () => {
    const dir = sandbox();
    const script = file(join(dir, 'firefox'), '#!/bin/sh\nexec /usr/lib/firefox/firefox "$@" # was /snap/bin/firefox\n', true);
    expect(isSnapFirefox(script)).toBe(false);
  });

  it('says a missing file is not Snap', () => {
    expect(isSnapFirefox(join(sandbox(), 'missing'))).toBe(false);
  });
});

describe('firefoxRunning', () => {
  function profileOf(dataDir: string): string {
    const dir = join(dataDir, 'firefox_mcp_profile');
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  it('says no Firefox runs where no lock file exists', () => {
    expect(firefoxRunning(join(sandbox(), 'work'), 'linux')).toBe(false);
  });

  it.skipIf(!LINKS)('on Linux, a lock link to a live pid is a running Firefox, and to a dead pid is not', () => {
    const dataDir = sandbox();
    symlinkSync(`host:+${process.pid}`, join(profileOf(dataDir), 'lock'));
    expect(firefoxRunning(dataDir, 'linux')).toBe(true);

    const stale = sandbox();
    symlinkSync(`host:+${deadPid()}`, join(profileOf(stale), 'lock'));
    expect(firefoxRunning(stale, 'linux')).toBe(false);
  });

  it.skipIf(!LINKS)('on macOS, a .parentlock link to a live pid is a running Firefox (the symlink fallback of nsProfileLock)', () => {
    const dataDir = sandbox();
    symlinkSync(`host:+${process.pid}`, join(profileOf(dataDir), '.parentlock'));
    expect(firefoxRunning(dataDir, 'darwin')).toBe(true);
  });

  it('on macOS, a plain .parentlock file is not evidence of a running Firefox: it stays after the exit', () => {
    const dataDir = sandbox();
    file(join(profileOf(dataDir), '.parentlock'));
    expect(firefoxRunning(dataDir, 'darwin')).toBe(false);
  });

  it('on Windows, no parent.lock means no running Firefox', () => {
    expect(firefoxRunning(sandbox(), 'win32')).toBe(false);
  });

  it('on Windows, a parent.lock that opens is not held, though the file stays after the exit', () => {
    const dataDir = sandbox();
    file(join(profileOf(dataDir), 'parent.lock'));
    expect(firefoxRunning(dataDir, 'win32')).toBe(false);
  });

  it.skipIf(!LINKS)('on Windows, a parent.lock that cannot be opened counts as held by a running Firefox', () => {
    // Firefox creates parent.lock with no sharing, so another open fails while it runs. A link that loops is the same kind of
    // failure here: the file exists and cannot be opened.
    const dataDir = sandbox();
    symlinkSync('parent.lock', join(profileOf(dataDir), 'parent.lock'));
    expect(firefoxRunning(dataDir, 'win32')).toBe(true);
  });
});

describe('openFirefoxSession', () => {
  const profile = { name: 'work' };

  function profileDir(): string {
    return join(process.env.HOME as string, '.omc', 'browser', 'work');
  }

  function writeOwner(dir: string, pid: number): void {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'omc-owner.json'), JSON.stringify({ pid, start: '' }));
  }

  function ownerPidOf(dir: string): number {
    return JSON.parse(readFileSync(join(dir, 'omc-owner.json'), 'utf8')).pid;
  }

  it.skipIf(!LINKS)('gives a copy, not the profile dir, when its owner is gone and a Firefox still runs on it', async () => {
    const dataDir = profileDir();
    const dead = deadPid();
    writeOwner(dataDir, dead);
    mkdirSync(join(dataDir, 'firefox_mcp_profile'), { recursive: true });
    symlinkSync(`host:+${process.pid}`, join(dataDir, 'firefox_mcp_profile', 'lock'));

    const session = await openFirefoxSession({ profile, env: {}, pid: 4242 });
    expect(session.dataDir).toBe(`${dataDir}.sessions/4242`);
    // The profile dir keeps the owner it had: the session took no claim on the running Firefox's dir.
    expect(ownerPidOf(dataDir)).toBe(dead);
    await session.close();
    expect(existsSync(session.dataDir)).toBe(false);
  });

  it.skipIf(!LINKS)('takes over the profile dir when its owner is gone and no Firefox runs on it', async () => {
    const dataDir = profileDir();
    writeOwner(dataDir, deadPid());
    mkdirSync(join(dataDir, 'firefox_mcp_profile'), { recursive: true });
    symlinkSync(`host:+${deadPid()}`, join(dataDir, 'firefox_mcp_profile', 'lock'));

    const session = await openFirefoxSession({ profile, env: {}, pid: 4242 });
    expect(session.dataDir).toBe(dataDir);
    expect(ownerPidOf(dataDir)).toBe(4242);
  });

  it('gives a second session that starts while the first one holds the dir a copy without the lock files', async () => {
    const dataDir = profileDir();
    const first = await openFirefoxSession({ profile, env: {}, pid: process.pid });
    expect(first.dataDir).toBe(dataDir);
    file(join(dataDir, 'prefs.js'), 'user_pref("a", 1);');
    file(join(dataDir, 'parent.lock'));
    file(join(dataDir, '.parentlock'));

    const second = await openFirefoxSession({ profile, env: {}, pid: 4242 });
    expect(second.dataDir).toBe(`${dataDir}.sessions/4242`);
    expect(readFileSync(join(second.dataDir, 'prefs.js'), 'utf8')).toBe('user_pref("a", 1);');
    expect(existsSync(join(second.dataDir, 'parent.lock'))).toBe(false);
    expect(existsSync(join(second.dataDir, '.parentlock'))).toBe(false);
    await second.close();
    expect(existsSync(second.dataDir)).toBe(false);
  });
});
