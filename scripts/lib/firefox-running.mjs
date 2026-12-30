/* global process */
/**
 * Whether a native Firefox runs on a data dir. The launcher and the Firefox hub both ask before they start or take over a Firefox
 * on a profile.
 */
import { closeSync, openSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { FIREFOX_PROFILE_DIR } from './firefox-hub-protocol.mjs';

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// Whether a link in FIREFOX_PROFILE_DIR names a pid that is alive. Firefox writes `host:+pid` of itself into the link while it runs, and a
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
  const profile = join(dataDir, FIREFOX_PROFILE_DIR);
  if (platform === 'win32') return heldOpen(join(profile, 'parent.lock'));
  return pidLinkAlive(join(profile, platform === 'darwin' ? '.parentlock' : 'lock'));
}
