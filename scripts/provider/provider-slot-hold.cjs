#!/usr/bin/env node
// Session slot holder for a limit pause: takes and holds every free session slot of the profile while it runs,
// so no new provider session can start (a launcher or worker wrapper waits for limits.slotWaitMs and then aborts;
// `provider-task start` refuses with exit 3). Meant as the pause_command of the five-hour limit guard: the guard
// starts it when a pause that holds every session begins, and closes the pipe of its standard input when the pause
// is over, when the guard is stopped and when the guard dies in any way, so the pool is blocked exactly while the
// pause lasts, and never longer than the holder runs.
// Each take is the atomic tryAcquireSlot of lib/slots.cjs: the check and the take are one step under the lock, so a
// free-slot check that runs in parallel (a status read, `provider-task start`) can hold a slot for a moment but
// cannot take one away for good. The hold itself is marked (claimPause of lib/slots.cjs): while the pause marker
// stands, no regular taker takes a slot, also not one that a running session frees between the passes of the
// holder - the marker makes the pause visible to the takers, so the pool is held by rule and not by the holder
// winning a race against them. Only the slots the holder took itself are released (releaseSlot checks the pid in
// the file); slots of other processes stay. When the holder dies with its slots, the dead pid makes the next
// start clean them and drop its marker: the pool unlocks itself.
'use strict';
const { mkdirSync } = require('node:fs');
const { loadProfile, ProfileError, statePath } = require('./lib/profile.cjs');
const { mask } = require('./lib/redact.cjs');
const { holdSlots, POLL_MS, sessionLimit } = require('./lib/slots.cjs');
const { hardenWindowsExeSearch } = require('../lib/windows-search.cjs');
const { loadUserSwitches } = require('./lib/user-switches.cjs');

hardenWindowsExeSearch();
// The switches of the user's settings.json go into the environment before the first read of process.env.
loadUserSwitches(process.env);

const NAME = 'provider-slot-hold';
const fail = (code, text) => { console.error(`${NAME}: ${mask(text)}`); process.exit(code); };

let profile;
let limit;
try {
  // sessionLimit runs in the handled block: the profile schema accepts a limit above the 1024 the slot module
  // imposes, and the check must end as a masked configuration error (status 2, the guard restarts the holder on
  // its later checks), not as a raw failure with a stack trace after the block has finished.
  profile = loadProfile(process.env).profile;
  limit = sessionLimit(profile);
} catch (e) {
  if (e instanceof ProfileError) fail(e.exit ?? 2, `${e.message}; slot hold aborted`);
  throw e;
}
const dir = statePath(profile, process.env, 'slots');
try {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
} catch (e) {
  fail(2, `cannot create the slot directory ${dir} (${mask(String(e?.message ?? e))}); slot hold aborted`);
}

const holder = holdSlots(dir, limit);
let done = false;
let announced = false;
let refill = null;
let lastErrorAt = 0;

const finish = (why) => {
  if (done) return;
  done = true;
  if (refill) clearTimeout(refill);
  const released = holder.release();
  process.stdout.write(`${NAME}: released ${released} held provider session slot(s) (${why})\n`);
};

process.stdin.resume();
process.stdin.once('end', () => finish('end of input'));
process.stdin.once('close', () => finish('end of input'));
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(signal, () => {
    // The release alone does not end the process: the standard input stays referenced, and the guard would see
    // the holder as running for the rest of the pause without it ever holding again. The signal closes the
    // input after the release, so the holder ends and the guard runs it again while the pause lasts.
    finish(`${signal} received`);
    process.stdin.destroy();
  });
}

// Fill at once (take every free slot in a tight loop), then keep the pool full while the pause lasts: a pass that
// finds nothing free waits POLL_MS, the cadence at which a start polls for a slot. A failed pass is not the end:
// the loop goes on, so a transient error only delays the hold, and one message per minute says why.
const tick = () => {
  if (done) return;
  let took = false;
  try {
    took = holder.take();
  } catch (e) {
    const now = Date.now();
    if (now - lastErrorAt >= 60_000) {
      lastErrorAt = now;
      console.error(`${NAME}: slot pass failed (${mask(String(e?.message ?? e))}); the hold goes on`);
    }
  }
  if (took) {
    if (!announced) {
      announced = true;
      process.stdout.write(`${NAME}: holding free provider session slots (limit ${limit}); new provider sessions wait or abort\n`);
    }
    setImmediate(tick);
  } else {
    refill = setTimeout(tick, POLL_MS);
  }
};
tick();
