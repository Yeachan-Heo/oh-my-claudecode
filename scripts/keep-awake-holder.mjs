#!/usr/bin/env node
/* global process, setTimeout */
// Holder of the keep-awake leases (scripts/lib/keep-awake.mjs): a detached process that runs one sleep inhibitor while any lease
// is live. Once none is, it removes its record and ends, which ends the inhibitor too. An inhibitor that fails while a lease is live
// ends the holder the same way, after it records the failure. It reads no session input.
import { spawn } from 'child_process';
import { rmSync } from 'fs';
import {
  beatHolder,
  hasLiveLease,
  holderPath,
  inhibitorCommand,
  inhibitorStdio,
  keepAwakeDir,
  keepAwakePlatform,
  keepAwakePollMs,
  readHolder,
  recordInhibitorFailure,
} from './lib/keep-awake.mjs';
import { withStateFileLockSync } from './lib/state-lock.mjs';

function run() {
  const dir = keepAwakeDir();
  const record = holderPath();
  const pollMs = keepAwakePollMs(process.env);
  let inhibitor = null;
  let inhibitorStarted = false;

  // Started once. An inhibitor that fails or ends while a lease is live cannot keep the computer awake: the holder records the
  // failure (the next touch reports it and waits before it starts a holder again) and ends like a signalled holder.
  const startInhibitor = () => {
    if (inhibitorStarted) return;
    inhibitorStarted = true;
    const platform = keepAwakePlatform(process.env);
    const [command, ...args] = inhibitorCommand(platform, process.pid) ?? [];
    if (!command) return;
    inhibitor = spawn(command, args, { stdio: inhibitorStdio(platform), windowsHide: true });
    const failed = () => {
      inhibitor = null;
      try {
        recordInhibitorFailure(command);
      } catch {
        // The failure is still acted on: the holder ends either way.
      }
      stop();
    };
    inhibitor.on('error', failed);
    inhibitor.on('exit', failed);
  };

  // The WSL inhibitor ends when its stdin closes, which the exit of this process also does: that covers a holder that is killed.
  const finish = () => {
    if (inhibitor) {
      inhibitor.stdin?.destroy();
      inhibitor.kill();
    }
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
      beatHolder(record);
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
