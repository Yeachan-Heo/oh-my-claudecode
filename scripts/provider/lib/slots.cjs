// Session slots: a machine-wide limit on concurrently running provider sessions.
// A slot is a JSON file { pid, ts } in <stateDir>/slots. Dead owners, slots of this same pid
// (a previous life of a recycled pid) and corrupt or very old slots are removed while a slot is
// taken, unless the taker names them as slots it still holds (ownSlots, how holdSlots keeps its own).
// Starts above the limit wait (polling) for profile.limits.slotWaitMs; 0 means refuse at once.
// Races between parallel starts are serialized by a lock file (O_EXCL, owner pid and timestamp inside).
const { closeSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync, writeSync } = require('node:fs');
const { join } = require('node:path');
const { ProfileError, statePath } = require('./profile.cjs');

const POLL_MS = 200;
const LOCK_MAX_AGE_MS = 60_000;
// Slots older than this are treated as stale: 24 days (24 * 86400 * 1000 ms).
const SLOT_MAX_AGE_MS = 24 * 86400_000;

// True when the process exists, including one owned by another user (EPERM).
const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (e) { return Boolean(e && e.code === 'EPERM'); }
};

// The session limit of a profile, validated the way every slot taker validates it.
function sessionLimit(profile) {
  const limit = profile.limits.maxSessions;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1024) {
    throw new ProfileError('config', 'limits.maxSessions must be an integer from 1 to 1024');
  }
  return limit;
}


// Takes a slot for this process. Returns { ok: true, file, waitedMs } or { ok: false, reason }.
function acquireSlot(profile, env = process.env) {
  const limit = sessionLimit(profile);
  const waitMs = profile.limits.slotWaitMs;
  if (!Number.isFinite(waitMs) || waitMs < 0) throw new ProfileError('config', 'limits.slotWaitMs must be a number of ms >= 0');
  const dir = statePath(profile, env, 'slots');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const start = Date.now();
  const deadline = start + waitMs;
  for (;;) {
    const file = tryAcquireSlot(dir, limit);
    if (file) return { ok: true, file, waitedMs: Date.now() - start };
    if (Date.now() >= deadline) {
      return { ok: false, reason: `no free provider session slot (limit ${limit}); waited ${Date.now() - start} ms and the start was aborted` };
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, POLL_MS);
  }
}

// One attempt under the lock. Returns the slot file path, or null when the lock is held or no slot is free.
// `ownSlots` (the paths of the slots this process still holds, see holdSlots) keeps those slots of this same
// pid in the scan, which would otherwise be removed as a recycled pid's previous life.
function tryAcquireSlot(dir, limit, ownSlots = null) {
  const lock = join(dir, '.lock');
  let fd;
  try {
    fd = openSync(lock, 'wx');
  } catch (e) {
    if (e && e.code !== 'EEXIST') throw e;
    let owner = null;
    try { owner = JSON.parse(readFileSync(lock, 'utf8')); } catch {
      // Unreadable content (an empty file) is the gap between openSync(wx) and writeSync of a live owner, not a dead lock: the age comes from the
      // mtime of the lock file, as for the other locks of this package. A fresh one is waited for like a live owner's lock, one older than
      // LOCK_MAX_AGE_MS is taken over; taking it over at once would let two starts count the same free capacity.
      let st = null;
      try { st = statSync(lock); } catch { return null; } // the lock vanished: the next attempt
      if (Date.now() - st.mtimeMs < LOCK_MAX_AGE_MS) return null;
    }
    if (owner && alive(owner.pid) && Date.now() - owner.ts < LOCK_MAX_AGE_MS) return null;
    try { unlinkSync(lock); } catch { /* another process took it over */ }
    return null;
  }
  // The owner is recognised by a token written into the lock, not by the inode: a file system hands the number of a removed file to the
  // next file it creates, so after a takeover the lock of the next owner can have the same inode as this one.
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  let written = false;
  try {
    writeSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now(), token }));
    written = true;
    const live = [];
    for (const name of readdirSync(dir)) {
      if (!/^slot-/.test(name)) continue;
      const file = join(dir, name);
      let slot = null;
      try { slot = JSON.parse(readFileSync(file, 'utf8')); } catch {
        try { unlinkSync(file); } catch { /* race */ }
        continue;
      }
      if (!ownSlots?.has(file) && (!alive(slot.pid) || slot.pid === process.pid || Date.now() - slot.ts > SLOT_MAX_AGE_MS)) {
        try { unlinkSync(file); } catch { /* race */ }
        continue;
      }
      live.push(slot);
    }
    if (live.length >= limit) return null;
    const file = join(dir, `slot-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
    writeFileSync(file, JSON.stringify({ pid: process.pid, ts: Date.now() }));
    return file;
  } finally {
    closeSync(fd);
    // Removed only while it still holds this process's token: after a long stall the lock may have been taken over, and the file at
    // this path then belongs to another owner, whose critical section this must not open to a third start.
    try { if (written && JSON.parse(readFileSync(lock, 'utf8')).token === token) unlinkSync(lock); } catch { /* gone, or taken over by another process */ }
  }
}

// Releases a slot owned by this process. A slot with another pid (pid recycled during our life) stays.
function releaseSlot(file) {
  let slot = null;
  try { slot = JSON.parse(readFileSync(file, 'utf8')); } catch { return false; }
  if (!slot || slot.pid !== process.pid) return false;
  try { unlinkSync(file); return true; } catch { return false; }
}


// Takes and holds every free slot for this process: the pool holder that keeps new provider sessions from starting
// while a limit pause lasts (provider-slot-hold.cjs). take() is one atomic tryAcquireSlot (the check and the take are
// one step under the lock, no separate look-then-take); the slots this process already holds go back in as ownSlots,
// because the same-pid rule of the scan would otherwise remove them as a recycled pid's previous life. release()
// hands the held slots to releaseSlot, so only slots with this pid go and slots of other processes stay.
function holdSlots(dir, limit) {
  const held = [];
  return {
    take() {
      const file = tryAcquireSlot(dir, limit, new Set(held));
      if (!file) return false;
      held.push(file);
      return true;
    },
    count: () => held.length,
    release() {
      let released = 0;
      for (const file of held.splice(0)) {
        try { if (releaseSlot(file)) released += 1; } catch { /* one failed release does not stop the others */ }
      }
      return released;
    },
  };
}


module.exports = { acquireSlot, tryAcquireSlot, releaseSlot, holdSlots, sessionLimit, POLL_MS, SLOT_MAX_AGE_MS };
