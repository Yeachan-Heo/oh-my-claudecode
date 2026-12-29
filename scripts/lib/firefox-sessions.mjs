/* global process, console */
/**
 * Data dirs of the native Firefox driver. The first session of a profile runs on the profile's own data dir
 * (browserDataDir) and claims it with an owner file that holds the launcher's pid and start identity. A session that starts
 * while a live process holds that dir runs on a copy under `<dir>.sessions/<pid>`, which the copy's own owner file marks as live
 * while it is in use. The copy carries the logins of the profile, and it is removed when its session ends.
 *
 * Claims are taken under the profile's state lock, so two launchers cannot both take the dir. An owner whose process is gone, or
 * whose pid was reused, is taken over unless a Firefox still runs on the dir; copies of such owners are removed at the next start.
 */
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { browserDataDir, browserStateDir, refusePersonalProfile } from './browser-profiles.mjs';
import { lockOwnerLive, startTimeOf, withLock } from './browser-session.mjs';
import { publishOwnerFile } from './state-lock.mjs';

const OWNER_FILE = 'omc-owner.json';
// The Firefox MCP server keeps its profile in this folder of the data dir, and its `lock` link is there too.
const MCP_PROFILE_DIR = 'firefox_mcp_profile';
// A close waits this long for Firefox to let go of its data dir, and for the copy to stay removed. Past it, the close goes on.
const CLOSE_WAIT_MS = 5_000;
const CLOSE_STEP_MS = 250;
// Files of a Firefox profile that belong to one running Firefox, or are caches. A copy leaves them out. The owner file is left
// out too, and so is the temporary file it is published from.
const SKIPPED = new Set(['lock', '.parentlock', 'parent.lock', 'cache2', 'startupCache', 'crashes', 'minidumps']);

function skipped(name) {
  return SKIPPED.has(name) || name === OWNER_FILE || name.startsWith(`${OWNER_FILE}.`);
}

function readOwner(dir) {
  try {
    const owner = JSON.parse(readFileSync(join(dir, OWNER_FILE), 'utf8'));
    return Number.isSafeInteger(owner.pid) ? owner : null;
  } catch {
    return null;
  }
}

// An owner is live when its process is alive with the identity it recorded, or when that identity cannot be read (lockOwnerLive).
function ownerLive(owner) {
  return owner !== null && lockOwnerLive(owner.pid, owner.start);
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// Whether a link in MCP_PROFILE_DIR names a pid that is alive. Firefox writes `host:+pid` of itself into the link while it runs, and a
// clean exit removes the link; a link left by a crash names a pid that is dead, so that is not running.
function pidLinkAlive(path) {
  let target;
  try {
    target = readlinkSync(path);
  } catch {
    return false;
  }
  const pid = Number.parseInt(target.slice(target.lastIndexOf(':') + 1).replace(/^\+/, ''), 10);
  return Number.isSafeInteger(pid) && pidAlive(pid);
}

// Whether a file can be opened by this process. Firefox creates parent.lock with no sharing and keeps it open while it runs, so an
// open that fails for any reason but a missing file means it is held. A file that opens is not held, though it stays after the exit.
function heldOpen(path) {
  let fd;
  try {
    fd = openSync(path, 'r');
  } catch (error) {
    return error.code !== 'ENOENT';
  }
  closeSync(fd);
  return false;
}

/**
 * Whether a Firefox runs on `dataDir`. Mozilla's nsProfileLock.cpp leaves a different lock file per platform, and a file that exists
 * proves nothing on its own, because it stays after the exit:
 * - Linux: `lock`, a link to `host:+pid`, removed on a clean exit.
 * - macOS: `.parentlock`, held with an fcntl lock that Node cannot query. Only the link fallback of nsProfileLock names a pid, so a
 *   plain `.parentlock` file is not read as running: a macOS Firefox holding its fcntl lock is not seen here.
 * - Windows: `parent.lock`, created with no sharing and never deleted; a running Firefox holds it open, so it cannot be opened.
 */
export function firefoxRunning(dataDir, platform = process.platform) {
  const profile = join(dataDir, MCP_PROFILE_DIR);
  if (platform === 'win32') return heldOpen(join(profile, 'parent.lock'));
  return pidLinkAlive(join(profile, platform === 'darwin' ? '.parentlock' : 'lock'));
}

// Waits, up to CLOSE_WAIT_MS, until the Firefox of `dataDir` has exited.
async function waitForFirefox(dataDir) {
  const deadline = Date.now() + CLOSE_WAIT_MS;
  while (firefoxRunning(dataDir) && Date.now() < deadline) await sleep(CLOSE_STEP_MS);
  if (firefoxRunning(dataDir)) {
    console.error(`omc-browser: Firefox is still running on ${dataDir} after ${CLOSE_WAIT_MS / 1000} s; its profile is released anyway`);
  }
}

// Publishes the owner file of `dir` for `pid`. It is written under a temporary name and linked into place, so a reader sees
// either no owner file or a complete one.
function claimDir(dir, pid) {
  const content = JSON.stringify({ pid, start: startTimeOf(pid) });
  const temp = join(dir, `${OWNER_FILE}.${pid}.tmp`);
  writeFileSync(temp, content, { mode: 0o600 });
  try {
    publishOwnerFile(temp, join(dir, OWNER_FILE), content);
  } finally {
    rmSync(temp, { force: true });
  }
}

// Copies the profile files that a new Firefox may use, leaving out the skipped names. A file that vanishes while it is copied is
// skipped; the copy is taken while the profile may still be written, so a missing file is not an error.
function copyTree(src, dst) {
  let entries;
  try {
    entries = readdirSync(src, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    if (skipped(entry.name)) continue;
    const from = join(src, entry.name);
    const to = join(dst, entry.name);
    if (entry.isDirectory()) {
      mkdirSync(to, { mode: 0o700, recursive: true });
      copyTree(from, to);
    } else if (entry.isFile()) {
      try {
        copyFileSync(from, to);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    // Symbolic links and other entries are not copied.
  }
}

// Removes a copy until two checks in a row find it gone: Firefox may still write into the copy after one removal, and then
// re-create files in it. Returns false when that is not confirmed within CLOSE_WAIT_MS.
async function removeCopy(dir) {
  const deadline = Date.now() + CLOSE_WAIT_MS;
  let absent = 0;
  for (;;) {
    removeQuietly(dir);
    absent = existsSync(dir) ? 0 : absent + 1;
    if (absent === 2) return true;
    if (Date.now() >= deadline) return false;
    await sleep(CLOSE_STEP_MS);
  }
}

// The copy goes once the Firefox that runs on it has exited, so that Firefox cannot write into it after the removal.
async function closeCopy(dir) {
  await waitForFirefox(dir);
  if (!(await removeCopy(dir))) {
    console.error(`omc-browser: cannot confirm that the profile copy ${dir} was removed; remove it by hand`);
  }
}

// Removes a copy dir. A failure is reported and does not stop the caller: a copy that stays is swept at a later start.
function removeQuietly(dir) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    console.error(`omc-browser: cannot remove the profile copy ${dir}: ${error.message}`);
  }
}

// Removes the copies whose session is gone. A copy with a live owner belongs to a running session and stays. Each copy is handled
// on its own, so a copy that cannot be removed does not stop the others or the start of the session.
function removeDeadCopies(sessions) {
  let names;
  try {
    names = readdirSync(sessions);
  } catch (error) {
    if (error.code !== 'ENOENT') console.error(`omc-browser: cannot read the profile copies in ${sessions}: ${error.message}`);
    return;
  }
  for (const name of names) {
    const dir = join(sessions, name);
    if (!ownerLive(readOwner(dir))) removeQuietly(dir);
  }
}

/**
 * Claims the data dir for one native Firefox session. Returns `{ dataDir, close }`: the dir the Firefox of this session runs on,
 * and an async function to await when the session ends. Throws when the profile's dir is a personal browser profile.
 */
export async function openFirefoxSession({ profile, env, pid = process.pid }) {
  refusePersonalProfile(profile, { env });
  const dataDir = browserDataDir(profile.name);
  const sessions = `${dataDir}.sessions`;
  const copy = join(sessions, String(pid));
  mkdirSync(browserStateDir(), { recursive: true });

  const claimed = await withLock(join(browserStateDir(), `${profile.name}.firefox.lock`), async () => {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    removeDeadCopies(sessions);
    // A dir is in use while its owner lives, or while a Firefox runs on it after its owner is gone (an orphan): this session gets its
    // own copy then. The owner goes in before the copy, so no sweep removes it.
    if (ownerLive(readOwner(dataDir)) || firefoxRunning(dataDir)) {
      removeQuietly(copy);
      mkdirSync(copy, { recursive: true, mode: 0o700 });
      claimDir(copy, pid);
      return false;
    }
    rmSync(join(dataDir, OWNER_FILE), { force: true });
    claimDir(dataDir, pid);
    return true;
  });

  if (claimed) {
    return {
      dataDir,
      close: async () => {
        await waitForFirefox(dataDir);
        if (readOwner(dataDir)?.pid === pid) rmSync(join(dataDir, OWNER_FILE), { force: true });
      },
    };
  }
  try {
    copyTree(dataDir, copy);
  } catch (error) {
    rmSync(copy, { recursive: true, force: true });
    throw error;
  }
  return {
    dataDir: copy,
    close: () => closeCopy(copy),
  };
}
