// Session slots: a machine-wide limit on concurrently running provider sessions.
// A slot is a JSON file { pid, ts, start } in <stateDir>/slots. Dead owners, slots of this same pid
// (a previous life of a recycled pid), slots whose start identity names another life of their pid, and corrupt
// slots or very old ones that name no identity are removed while a slot is taken, unless the taker names them as
// slots it still holds (ownSlots, how holdSlots keeps its own).
// Starts above the limit wait (polling) for profile.limits.slotWaitMs; 0 means refuse at once.
// Races between parallel starts are serialized by a lock file (owner pid and timestamp inside; created complete in one step, see createLock).
// A limit pause in force is a set of pause markers, one .pause-<pid> ({ pid, ts, start }) per live pool holder, written at
// the holder's start and removed at its release: while a live marker of another process stands, tryAcquireSlot refuses
// every regular taker (a holder is exempt while its own marker stands), so the pool stays held between the holder's
// refill passes instead of leaking a freed slot to a start that wins the race against the next pass. One file per
// holder, so the claim of a second holder never replaces the marker of a live first one.
const { closeSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync, writeSync } = require('node:fs');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const { ProfileError, statePath } = require('./profile.cjs');

const POLL_MS = 200;
const LOCK_MAX_AGE_MS = 60_000;
// Records that name no identity older than this are treated as stale: 24 days (24 * 86400 * 1000 ms). A record
// that names the start of its owner stays while that owner lives in the life it names, however old it is: the
// holder of a weekly pause that the guard extends at successive resets runs for weeks, and a fixed age would
// judge its live claim stale and let starts into the pause.
const SLOT_MAX_AGE_MS = 24 * 86400_000;

// True when the process exists, including one owned by another user (EPERM).
const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (e) { return Boolean(e && e.code === 'EPERM'); }
};
// The start identity of a process, in the format the reader's platform provides: on Linux field 22 of
// /proc/<pid>/stat, the clock ticks after boot at which the kernel started it (the same field provider-task.cjs
// stores for a started task); on macOS the start time ps reports (ms after the epoch); on Windows the .NET start
// time ticks of the process (ticks: prefix). Two lives of one pid get two values, which separates a live holder
// from a recycled pid. Every reader on one machine reads the same raw field, so the comparison needs no unit
// conversion. Null when it cannot be read: the process is gone, its procfs entry is hidden from this reader, or
// no probe of this platform answers in time. Null is not knowledge (see namesAnotherLife): records written
// without an identity are judged by the pid alone, and so is an identified record whose identity the reader
// cannot read back.
// startIdentities reads the identities of a whole set of pids with one probe of the platform: a Map from each
// valid pid to its identity or null. One probe process for the set, not one per pid: a taker judges every record
// of the slot directory under the slot lock, and on a host without procfs one probe process per record (a
// PowerShell start each on Windows) for a near-full pool of up to 1024 slots outlasts the lease of the lock
// (LOCK_MAX_AGE_MS), so another taker takes the lock of the live scan over as stale and counts the same free
// capacity. With one probe per scan of the records the critical section stays within a few probe timeouts,
// however many records stand.
function startIdentities(pids) {
  const ids = new Map();
  const probe = [];
  for (const pid of pids) {
    if (!Number.isSafeInteger(pid) || pid <= 0 || ids.has(pid)) continue;
    ids.set(pid, null);
    let stat;
    try { stat = readFileSync(`/proc/${pid}/stat`, 'utf8'); } catch { probe.push(pid); continue; } // no procfs: the probe of the platform names the start
    const start = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
    if (Number.isSafeInteger(start) && start > 0) ids.set(pid, start);
  }
  if (probe.length === 0) return ids;
  const platform = process.platform;
  // One output line per process that answered; a pid without a line stays null. Output of a probe that failed
  // to run, timed out or was killed is not parsed: a partial line could name a wrong start. The ps columns are
  // asked for with one -o each: BSD ps reads everything after the first = of a format as the header text of
  // that column, so pid=,lstart= in one argument would print no start there.
  const answered = (ps, parse) => {
    if (!ps || ps.error || ps.signal) return;
    for (const line of String(ps.stdout || '').split(/\r?\n/)) {
      const m = /^\s*(\d+)\s+(\S.*?)\s*$/.exec(line);
      if (!m || !ids.has(Number(m[1]))) continue;
      const start = parse(m[2]);
      if (start != null) ids.set(Number(m[1]), start);
    }
  };
  if (platform === 'darwin') {
    try {
      // lstart carries no zone: ps runs in UTC and the text is parsed as UTC, so the value is the same in every local zone.
      answered(spawnSync('ps', ['-p', probe.join(','), '-o', 'pid=', '-o', 'lstart='], { encoding: 'utf8', timeout: 2000, windowsHide: true, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } }), (text) => {
        const time = new Date(`${text} UTC`).getTime();
        return Number.isFinite(time) && time > 0 ? time : null;
      });
    } catch { /* no answer: the identities stay unknown */ }
  } else if (platform === 'win32') {
    try {
      const script = `Get-Process -Id ${probe.join(',')} -ErrorAction SilentlyContinue | ForEach-Object { try { if ($_.StartTime) { '{0} {1}' -f $_.Id, $_.StartTime.ToUniversalTime().Ticks } } catch { } }`;
      // The absolute path of the system PowerShell: a bare name would be searched in the cwd first (a planted powershell.exe runs with the rights of the caller).
      const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      answered(spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 3000, windowsHide: true }), (text) => (/^\d+$/.test(text) ? `ticks:${text}` : null));
    } catch { /* no answer: the identities stay unknown */ }
  }
  return ids;
}
const startIdentity = (pid) => startIdentities([pid]).get(pid) ?? null;
// True only when an identity read now proves that the process at the pid of a record lives another life than the
// one the record names (start, see startIdentity): a recycled pid. An identity that could not be read (null)
// proves nothing, so the record is judged by the pid alone: deleting the marker of a live holder whose probe
// timed out lets starts into its pause (the holder stays claimed and never restores it), and dropping the slot of
// a live session frees capacity that is in use. Such a record is not judged by the age limit either: it names an
// identity, and the age limit would end a live hold of weeks on the first probe that fails.
const namesAnotherLife = (record, current) => record.start != null && current != null && current !== record.start;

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

// Creates the lock file with its content already in it, in one step: the content goes into a private file first and
// that file is linked to the lock path (linkSync fails with EEXIST when a lock stands, as openSync(wx) does). A lock
// that is visible is therefore never empty: an owner killed at any point leaves no lock, or one that names it (a dead
// pid, taken over by the next taker at once), and never the empty file of the gap between openSync(wx) and writeSync,
// which a taker has to treat as a live owner's for LOCK_MAX_AGE_MS. A file system without hard links falls back to
// that exclusive create. Returns false when a lock stands. A private file that a kill left behind is removed once it
// is older than the lock lease (dropStalePrivateLocks).
function createLock(dir, lock, text) {
  const mine = join(dir, `.lock-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
  writeFileSync(mine, text, { flag: 'wx' });
  try {
    linkSync(mine, lock);
    return true;
  } catch (e) {
    if (e && e.code === 'EEXIST') return false;
    if (!(e && ['EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EISDIR'].includes(e.code))) throw e;
  } finally {
    try { unlinkSync(mine); } catch { /* gone */ }
  }
  let fd;
  try { fd = openSync(lock, 'wx'); } catch (e) {
    if (e && e.code === 'EEXIST') return false;
    throw e;
  }
  try { writeSync(fd, text); } finally { closeSync(fd); }
  return true;
}
function dropStalePrivateLocks(dir) {
  for (const name of readdirSync(dir)) {
    if (!name.startsWith('.lock-')) continue;
    try {
      const file = join(dir, name);
      if (Date.now() - statSync(file).mtimeMs > LOCK_MAX_AGE_MS) unlinkSync(file);
    } catch { /* gone, or taken by another taker */ }
  }
}

// Runs fn in the critical section of the slot lock. Returns what fn returns; undefined means the lock could not
// be taken (a live owner, one fresh with unreadable content, or a stale one taken over) and the caller waits
// for its next attempt.
function underSlotLock(dir, fn) {
  const lock = join(dir, '.lock');
  // The owner is recognised by a token written into the lock, not by the inode: a file system hands the number of a removed file to the
  // next file it creates, so after a takeover the lock of the next owner can have the same inode as this one.
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  if (!createLock(dir, lock, JSON.stringify({ pid: process.pid, ts: Date.now(), token }))) {
    let owner = null;
    try { owner = JSON.parse(readFileSync(lock, 'utf8')); } catch {
      // Unreadable content (a corrupt file; the module itself never publishes an empty one, see createLock) is judged by the age from the
      // mtime of the lock file, as for the other locks of this package. A fresh one is waited for like a live owner's lock, one older than
      // LOCK_MAX_AGE_MS is taken over; taking it over at once would let two starts count the same free capacity.
      let st = null;
      try { st = statSync(lock); } catch { return undefined; } // the lock vanished: the next attempt
      if (Date.now() - st.mtimeMs < LOCK_MAX_AGE_MS) return undefined;
    }
    if (owner && alive(owner.pid) && Date.now() - owner.ts < LOCK_MAX_AGE_MS) return undefined;
    try { unlinkSync(lock); } catch { /* another process took it over */ }
    return undefined;
  }
  try {
    dropStalePrivateLocks(dir);
    return fn();
  } finally {
    // Removed only while it still holds this process's token: after a long stall the lock may have been taken over, and the file at
    // this path then belongs to another owner, whose critical section this must not open to a third start.
    try { if (JSON.parse(readFileSync(lock, 'utf8')).token === token) unlinkSync(lock); } catch { /* gone, or taken over by another process */ }
  }
}

// One attempt to take a session slot for this process. Returns the slot file path, or null when the lock could
// not be taken, the pause of another process is in force, or no slot is free.
// `ownSlots` (the paths of the slots this process still holds, see holdSlots) keeps those slots of this same
// pid in the scan, which would otherwise be removed as a recycled pid's previous life.
function tryAcquireSlot(dir, limit, ownSlots = null) {
  const taken = underSlotLock(dir, () => {
    // A live pause of another process (the pool holder of a limit pause, see holdSlots) keeps every regular
    // taker out, also when a slot is free: the pause must hold the pool between the passes of the holder, or a
    // start that wins the race against a pass takes the capacity freed by an ended session and keeps it until
    // its provider exits, spending the quota the pause protects. The holder itself is exempt through its own pid.
    // A holder of the pause is exempt while its own marker stands, also beside the live markers of other holders:
    // they all hold the same pause, and the slots a holder takes are held by a holder, not leaked to a start.
    const pause = readPause(dir);
    const own = pause.some((h) => h.pid === process.pid);
    if (!own && pause.length > 0) return null;
    const live = [];
    const slots = [];
    for (const name of readdirSync(dir)) {
      if (!/^slot-/.test(name)) continue;
      const file = join(dir, name);
      let slot = null;
      try { slot = JSON.parse(readFileSync(file, 'utf8')); } catch {
        try { unlinkSync(file); } catch { /* race */ }
        continue;
      }
      slots.push({ file, slot });
    }
    // The identities of every identified slot of a live other process come from one probe (startIdentities).
    const ids = startIdentities(slots.filter(({ file, slot }) => !ownSlots?.has(file) && slot?.start != null && slot.pid !== process.pid && alive(slot.pid)).map(({ slot }) => slot.pid));
    for (const { file, slot } of slots) {
      // A slot whose writer chose to be identified beyond the pid (start, see startIdentity) belongs to the
      // process at that pid only while no start read there names another life (namesAnotherLife): a recycled
      // pid frees the capacity again, an identity this reader cannot read frees nothing. Such a slot of a
      // process that still lives in that life stays counted however old it is (the held slots of a holder of a
      // pause of weeks, a session that runs for weeks); only a slot that names no identity is judged by its age.
      if (!ownSlots?.has(file) && (!alive(slot.pid) || slot.pid === process.pid || (slot.start == null && Date.now() - slot.ts > SLOT_MAX_AGE_MS) || namesAnotherLife(slot, ids.get(slot.pid) ?? null))) {
        try { unlinkSync(file); } catch { /* race */ }
        continue;
      }
      live.push(slot);
    }
    if (live.length >= limit) return null;
    // A claim of the module cannot land inside this critical section any more (claimPause publishes under the
    // same lock), but a marker can still appear here from a writer that ignores the lock, and the slot write is
    // the point of no return: the pause is read again right before the slot is written, so a taker that read the
    // pause before such a marker does not write a slot into the pause when it resumes after a stall in the scan.
    const pauseAgain = readPause(dir);
    if (!own && pauseAgain.length > 0) return null;
    const file = join(dir, `slot-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
    writeFileSync(file, JSON.stringify({ pid: process.pid, ts: Date.now(), start: startIdentity(process.pid) }));
    return file;
  });
  return taken ?? null;
}

// Releases a slot owned by this process. A slot with another pid (pid recycled during our life) stays.
function releaseSlot(file) {
  let slot = null;
  try { slot = JSON.parse(readFileSync(file, 'utf8')); } catch { return false; }
  if (!slot || slot.pid !== process.pid) return false;
  try { unlinkSync(file); return true; } catch { return false; }
}

// One predicate for every judgement of a pause marker: a marker is live when the identity it claims still holds.
// A marker that names the start of its writer (start, see startIdentity) belongs to the process at that pid only
// while no start read there names another life (namesAnotherLife; current is the identity read for its pid, null
// when it cannot be read), so a recycled pid fails the check although signal 0 still reaches it. A
// marker of a process that still lives in the life it names is live however old it is: the hold of a pause that
// lasts for weeks outruns any fixed age, and an aged-out marker would be deleted by the next taker while the
// holder keeps running, so starts get into the continuing pause. The age limit judges the markers that cannot
// prove their life (no field, from an older writer or a system without procfs): pid alone, and not too old.
// Beyond that a marker is this process's own (the holder is exempt while its own marker stands).
const pauseIsLive = (pause, current) => Boolean(pause)
  && !namesAnotherLife(pause, current)
  && (pause.pid === process.pid || (alive(pause.pid) && (pause.start != null || Date.now() - pause.ts <= SLOT_MAX_AGE_MS)));
// The judgement of a set of parsed markers: the live ones, with the identities of all identified markers read in
// one probe (startIdentities), not one probe per marker.
const liveMarkers = (markers) => {
  const ids = startIdentities(markers.filter((pause) => pause?.start != null).map((pause) => pause.pid));
  return markers.filter((pause) => pauseIsLive(pause, pause ? ids.get(pause.pid) ?? null : null));
};
// One read-only scan of the pause markers in the slot directory: the entries ({ pid, ts, start }) of the live
// holders (pauseIsLive above; see holdSlots). Markers of dead holders are ignored here, not removed: the
// scan of a read-only consumer (the free-slot check of provider-task start) changes nothing, the cleanup is the next
// taker's (readPause). Unreadable content is ignored and blocks nothing: a concurrent claim can be caught mid-write,
// and a corrupt marker can never become valid again on its own.
function pauseInForce(dir) {
  const markers = [];
  let entries = [];
  try { entries = readdirSync(dir); } catch { return markers; }
  for (const name of entries) {
    if (!/^\.pause-/.test(name)) continue;
    try { markers.push(JSON.parse(readFileSync(join(dir, name), 'utf8'))); } catch { continue; }
  }
  return liveMarkers(markers);
}

// The live pause of the directory for a taker, with the cleanup: a parsed marker that is not live (a dead holder,
// one past the age limit that names no identity, one whose start identity names another life of its pid) is
// removed, so a holder that died without its release unlocks the pool here too, also when the OS has handed its
// pid to an unrelated process.
// Every marker is judged on its own content freshly read by this cleanup (the identities of all of them from one
// probe, see liveMarkers), not against a set an earlier scan built:
// a marker can appear between the scans (a publisher that ignores the lock writes one while a taker is stalled
// inside its critical section; the claims of the module itself take the lock, so they cannot), and a marker judged
// on a stale set would unlink the only marker of a live holder, which never recreates it. The set that comes back
// is scanned after the cleanup: a marker published while this read ran is preserved by the cleanup and stands in
// the returned set, so a taker (which reads the pause again right before it writes its slot) cannot pass its
// recheck on a pre-cleanup snapshot while a live pause stands.
function readPause(dir) {
  const read = [];
  for (const name of readdirSync(dir)) {
    if (!/^\.pause-/.test(name)) continue;
    const file = join(dir, name);
    try { read.push({ file, pause: JSON.parse(readFileSync(file, 'utf8')) }); } catch { continue; }
  }
  const live = new Set(liveMarkers(read.map(({ pause }) => pause)));
  for (const { file, pause } of read) {
    if (!live.has(pause)) { try { unlinkSync(file); } catch { /* a parallel taker removed it */ } }
  }
  return pauseInForce(dir);
}

// Marks the pause in the slot directory when the holder starts: one marker file per holder (.pause-<pid>, see the
// header), so the claim of a second holder never replaces the marker of a live first one. Under the same lock the
// takers use, so the claim is serialized with every slot write and cannot land inside an open critical section
// (between the pause reads of a taker and its slot write): a taker that saw no pause writes no slot into one. The
// lock of another taker is waited for a few passes at most; if it still does not come, this call publishes nothing
// and the claim is left to the caller, which retries it on its next pass (holdSlots on every take), so the hold
// begins when the critical section that blocked it ends instead of cutting into it. A stale marker of a previous
// life of this pid is overwritten with a fresh one. The marker names the start identity of this process (start,
// see startIdentity), so a pid the OS later hands to another process cannot inherit the claim.
// Returns true when a write of this call landed, false
// when the lock did not come or the directory refused the marker (a directory or an unwritable file at the
// predictable path): the caller retries the claim (holdSlots on every take) instead of staying unmarked for the
// rest of the pause.
function claimPause(dir) {
  const file = join(dir, `.pause-${process.pid}`);
  let claimed = false;
  const claim = () => { writeFileSync(file, JSON.stringify({ pid: process.pid, ts: Date.now(), start: startIdentity(process.pid) }), 'utf8'); claimed = true; return true; };
  try {
    for (let tries = 0; tries < 10 && underSlotLock(dir, claim) !== true; tries += 1) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, POLL_MS);
    }
  } catch { /* judged by the return value: the caller retries the claim on its next pass */ }
  return claimed;
}

// Unmarks the pause at the release of the holder: only the marker of this pid goes (one file per holder, see
// claimPause), so the markers of holders that are still running stay and their own releases remove them.
function releasePause(dir) {
  const file = join(dir, `.pause-${process.pid}`);
  try {
    if (JSON.parse(readFileSync(file, 'utf8')).pid !== process.pid) return;
    unlinkSync(file);
  } catch { /* already gone */ }
}


// Takes and holds every free slot for this process: the pool holder that keeps new provider sessions from starting
// while a limit pause lasts (provider-slot-hold.cjs). The pause is claimed at the start (claimPause) and unmarked
// at the release (releasePause), so the pause marker stands exactly as long as the holder runs. A claim the
// directory refused at the start is retried on every take, and take() throws (the failed-pass path of the holder)
// while it does not stand: a holder without its marker would leak every slot a running session frees between the
// passes to a regular taker, because the marker is what keeps them out. take() is one atomic tryAcquireSlot
// (the check and the take are one step under the lock, no separate look-then-take); the slots this process already
// holds go back in as ownSlots, because the same-pid rule of the scan would otherwise remove them as a recycled
// pid's previous life. release() hands the held slots to releaseSlot, so only slots with this pid go and slots of
// other processes stay.
function holdSlots(dir, limit) {
  const held = [];
  let claimed = claimPause(dir);
  return {
    take() {
      if (!claimed) {
        claimed = claimPause(dir);
        if (!claimed) throw new Error(`the pause marker .pause-${process.pid} cannot be written in ${dir}; the hold takes no slot until the claim lands`);
      }
      const file = tryAcquireSlot(dir, limit, new Set(held));
      if (!file) return false;
      held.push(file);
      return true;
    },
    count: () => held.length,
    release() {
      releasePause(dir);
      let released = 0;
      for (const file of held.splice(0)) {
        try { if (releaseSlot(file)) released += 1; } catch { /* one failed release does not stop the others */ }
      }
      return released;
    },
  };
}


module.exports = { acquireSlot, tryAcquireSlot, releaseSlot, holdSlots, sessionLimit, pauseInForce, readPause, claimPause, startIdentity, startIdentities, namesAnotherLife, underSlotLock, POLL_MS, SLOT_MAX_AGE_MS };
