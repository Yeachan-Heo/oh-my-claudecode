#!/usr/bin/env node
/* global process, setTimeout */
// Holder of the keep-awake leases (scripts/lib/keep-awake.mjs): a detached process that runs one sleep inhibitor while any lease
// is live. Once none is, it removes its record and ends, which ends the inhibitor too. It reads no session input.
import { spawn } from 'child_process';
import { rmSync } from 'fs';
import { hasLiveLease, holderPath, inhibitorCommand, keepAwakeDir, keepAwakePollMs, readHolder } from './lib/keep-awake.mjs';
import { withStateFileLockSync } from './lib/state-lock.mjs';

function run() {
  const dir = keepAwakeDir();
  const record = holderPath();
  const pollMs = keepAwakePollMs(process.env);
  let inhibitor = null;
  let inhibitorStarted = false;

  // Started once: an inhibitor that fails or ends early is not retried, the next touch starts a new holder.
  const startInhibitor = () => {
    if (inhibitorStarted) return;
    inhibitorStarted = true;
    const [command, ...args] = inhibitorCommand(process.platform, process.pid) ?? [];
    if (!command) return;
    inhibitor = spawn(command, args, { stdio: 'ignore', windowsHide: true });
    inhibitor.on('error', () => { inhibitor = null; });
    inhibitor.on('exit', () => { inhibitor = null; });
  };

  const finish = () => {
    if (inhibitor) inhibitor.kill();
    process.exit(0);
  };

  // Removes this holder's record, under the same lock that ensureHolder takes before it starts a holder.
  const releaseRecord = () => {
    withStateFileLockSync(record, () => {
      if (readHolder(record).pid === process.pid) rmSync(record, { force: true });
    });
  };

  // A signalled holder removes its own record and ends, so the next touch starts a new one.
  const stop = () => {
    try {
      releaseRecord();
    } finally {
      finish();
    }
  };
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, stop);

  const check = () => {
    try {
      if (hasLiveLease(dir, Date.now())) {
        startInhibitor();
      } else {
        // The lease check repeats under the lock, so a touch that wrote a lease just before this point is seen.
        const outcome = withStateFileLockSync(record, () => {
          if (hasLiveLease(dir, Date.now())) return false;
          if (readHolder(record).pid === process.pid) rmSync(record, { force: true });
          return true;
        });
        if (outcome.value === true) finish();
      }
    } catch {
      // An unreadable lease directory ends the holder; the next touch starts a new one.
      finish();
    }
    setTimeout(check, pollMs);
  };

  check();
}

run();
