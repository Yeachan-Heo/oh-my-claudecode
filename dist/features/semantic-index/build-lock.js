/**
 * The build lock of a project's semantic index. One build per index runs at a time: the SessionStart child and
 * `omc index build` both take the lock first. The lock file holds the pid of its owner and the owner touches it every
 * minute while the build runs, so a lock nobody has touched for STALE_MS has no live owner, whatever its pid says.
 */
import { randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
/** The SessionStart build stops at this deadline (scripts/session-start.mjs). */
export const SEMANTIC_INDEX_BUILD_DEADLINE_MS = 15 * 60 * 1000;
const LOCK_FILE = 'build.lock';
/** Exists only while a stale lock is being replaced, so that one process at a time replaces it. */
const TAKEOVER_FILE = 'build.lock.takeover';
const TOUCH_MS = 60 * 1000;
const STALE_MS = SEMANTIC_INDEX_BUILD_DEADLINE_MS + 2 * TOUCH_MS;
/** Replacing a stale lock takes a few syscalls; a takeover file older than this was left by a crash. */
const TAKEOVER_STALE_MS = 60 * 1000;
/** The pid a lock file holds, or null when it cannot be read or holds no valid pid. */
function readPid(path) {
    try {
        const pid = Number(readFileSync(path, 'utf8'));
        return Number.isInteger(pid) && pid > 0 ? pid : null;
    }
    catch {
        return null;
    }
}
/**
 * Creates `target` holding this pid. The pid is written to a temp file first and the temp file is linked to `target`,
 * so `target` never exists half-written. The link fails when `target` exists: that is the lock being taken.
 */
function createLockFile(target) {
    const temp = `${target}.${process.pid}-${randomUUID()}.tmp`;
    writeFileSync(temp, String(process.pid), { flag: 'wx' });
    try {
        linkSync(temp, target);
        return true;
    }
    catch (error) {
        if (error.code === 'EEXIST')
            return false;
        return createExclusively(target);
    }
    finally {
        rmSync(temp, { force: true });
    }
}
/**
 * Creates `target` holding this pid with an exclusive write. It is the fallback where hard links are not available (exFAT,
 * FAT32, some network shares). Returns false when `target` exists.
 */
function createExclusively(target) {
    try {
        writeFileSync(target, String(process.pid), { flag: 'wx' });
        return true;
    }
    catch (error) {
        if (error.code === 'EEXIST')
            return false;
        throw error;
    }
}
function isOlderThan(path, ms) {
    try {
        return Date.now() - statSync(path).mtimeMs > ms;
    }
    catch {
        return false;
    }
}
/** Whether the lock belongs to a build that is still running: it was touched within STALE_MS and its pid is alive. */
function lockIsLive(path) {
    let mtimeMs;
    try {
        mtimeMs = statSync(path).mtimeMs;
    }
    catch {
        return false;
    }
    const pid = readPid(path);
    if (pid === null || Date.now() - mtimeMs > STALE_MS)
        return false;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (error) {
        // EPERM: the process exists under another user.
        return error.code === 'EPERM';
    }
}
/** Keeps the lock fresh while this process runs the build, and returns the release that removes it. */
function holdLock(path) {
    const touch = setInterval(() => {
        try {
            const now = new Date();
            utimesSync(path, now, now);
        }
        catch {
            // The lock is gone; the release below then has nothing to remove.
        }
    }, TOUCH_MS);
    touch.unref();
    return () => {
        clearInterval(touch);
        // A lock that another process took over is not this process's to remove.
        if (readPid(path) === process.pid)
            rmSync(path, { force: true });
    };
}
/**
 * Takes the takeover file. One that is older than TAKEOVER_STALE_MS was left by a crashed process: it is removed and
 * taken once more. A fresh one means another process is replacing the lock now.
 */
function acquireTakeover(path) {
    if (createLockFile(path))
        return true;
    if (!isOlderThan(path, TAKEOVER_STALE_MS))
        return false;
    rmSync(path, { force: true });
    return createLockFile(path);
}
/**
 * Replaces a stale lock. The takeover file lets one process at a time do it, and that process checks the lock again
 * under it, so two processes that both saw the stale lock cannot both replace it.
 */
function replaceStaleLock(dir, lock) {
    const takeover = join(dir, TAKEOVER_FILE);
    if (!acquireTakeover(takeover))
        return null;
    try {
        if (lockIsLive(lock))
            return null;
        rmSync(lock, { force: true });
        return createLockFile(lock) ? holdLock(lock) : null;
    }
    finally {
        rmSync(takeover, { force: true });
    }
}
/** Takes the build lock of the index at `dbPath`, or returns null while a live build holds it. */
export function takeBuildLock(dbPath) {
    const dir = dirname(dbPath);
    mkdirSync(dir, { recursive: true });
    const lock = join(dir, LOCK_FILE);
    if (createLockFile(lock))
        return holdLock(lock);
    if (lockIsLive(lock))
        return null;
    return replaceStaleLock(dir, lock);
}
/** Whether a build of the index at `dbPath` holds the lock now. */
export function isBuildRunning(dbPath) {
    return lockIsLive(join(dirname(dbPath), LOCK_FILE));
}
