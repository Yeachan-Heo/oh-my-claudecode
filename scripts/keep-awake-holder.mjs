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

// On WSL the inhibitor gets this long to exit after the end of its stdin, before the holder kills it. Other inhibitors are killed at once.
const WSL_EXIT_WAIT_MS = 5000;

function run() {
  const dir = keepAwakeDir();
  const record = holderPath();
  const pollMs = keepAwakePollMs(process.env);
  const platform = keepAwakePlatform(process.env);
  let inhibitor = null;
  let inhibitorStarted = false;
  let ending = false;

  // Started once. An inhibitor that fails or ends while a lease is live cannot keep the computer awake: the holder records the
  // failure (the next touch reports it and waits before it starts a holder again) and ends like a signalled holder.
  const startInhibitor = () => {
    if (inhibitorStarted) return;
    inhibitorStarted = true;
    const [command, ...args] = inhibitorCommand(platform, process.pid, pollMs) ?? [];
    if (!command) return;
    inhibitor = spawn(command, args, { stdio: inhibitorStdio(platform), windowsHide: true });
    // A line written to an inhibitor that has already ended fails with EPIPE. Its exit is handled below, so the error is ignored.
    inhibitor.stdin?.on('error', () => {});
    const failed = () => {
      // The holder ends the inhibitor on purpose when it ends, so that exit is not a failure.
      if (ending) return;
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

  // The WSL inhibitor reads one line per poll while a lease is live (see inhibitorCommand). Other platforms have no stdin to write to.
  const feed = () => {
    if (inhibitor?.stdin?.writable) inhibitor.stdin.write('\n');
  };

  // Ends the holder once. On WSL the inhibitor ends at the end of its stdin, so the holder closes stdin and waits for the exit, and
  // kills the inhibitor only when the wait runs out. Elsewhere the inhibitor is killed at once. A killed holder closes stdin too.
  const finish = () => {
    if (ending) return;
    ending = true;
    const child = inhibitor;
    if (!child || platform !== 'wsl') {
      child?.kill();
      process.exit(0);
    }
    child.once('exit', () => process.exit(0));
    setTimeout(() => {
      child.kill();
      process.exit(0);
    }, WSL_EXIT_WAIT_MS);
    child.stdin?.end();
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
        feed();
      } else {
        // The lease check repeats under the lock, so a touch that wrote a lease just before this point is seen.
        const outcome = withStateFileLockSync(record, () => {
          if (hasLiveLease(dir, Date.now())) return false;
          if (readHolder(record).pid === process.pid) rmSync(record, { force: true });
          return true;
        });
        if (outcome.value === true) return finish();
      }
    } catch {
      // An unreadable lease directory ends the holder; the next touch starts a new one.
      return finish();
    }
    setTimeout(check, pollMs);
  };

  check();
}

run();
