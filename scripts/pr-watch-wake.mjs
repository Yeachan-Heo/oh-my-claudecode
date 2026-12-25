#!/usr/bin/env node
/* global process, setTimeout */
// PR watch wake: a Stop hook with asyncRewake. It waits in the background; when a watched PR bound to this session has
// a pending event it writes the event to stderr and exits with 2, which wakes the idle session (the host passes stderr
// to Claude as a system reminder). Off unless OMC_PR_WATCH=1. Exits 0 at its time limit, when a newer waiter of the
// same session takes over, or at once for a session that does not own the events (ownsWatchEvents).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { readStdin } from './lib/stdin.mjs';
import { loadEnvelope } from './lib/context-text-loader.mjs';
import { ownsWatchEvents } from './lib/pr-watch-inbox.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const POLL_MS = 5_000;
// At most one wake per session per minute; events that arrive sooner wait for the next claim.
const WAKE_GAP_MS = 60_000;
// Bytes of event summaries that one wake claims and writes. Events beyond it stay pending for the next claim.
const SUMMARY_BYTES = 600;

function readWaiter(file) {
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

async function frame(body) {
  const envelope = await loadEnvelope();
  if (!envelope) return body;
  return envelope.untrustedEnvelope(body, 'process-output') || body;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Returns the exit code: 2 when events woke the session, 0 otherwise. */
async function run() {
  if (process.env.OMC_PR_WATCH !== '1') return 0;
  let data = {};
  try {
    data = JSON.parse((await readStdin()) || '{}');
  } catch {
    // Without a payload the session cannot be identified; nothing to wait for.
    return 0;
  }
  // Only the user's session is woken: a subagent, a team worker or a headless run leaves the events pending, without waiting.
  if (!ownsWatchEvents(data)) return 0;
  const sessionId = String(data.session_id || data.sessionId || '');
  const cwd = data.cwd || process.cwd();
  const store = await import(pathToFileURL(join(HERE, '..', 'dist', 'features', 'pr-watch', 'store.js')).href);
  const daemon = await import(pathToFileURL(join(HERE, '..', 'dist', 'features', 'pr-watch', 'daemon.js')).href);
  const root = store.prWatchRoot();
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const waiterFile = join(root, `waiter-${sessionId.replace(/[^A-Za-z0-9_-]/g, '_') || 'none'}.json`);
  const previous = readWaiter(waiterFile);
  const startMs = Date.now();
  const me = { pid: process.pid, startMs, lastWakeMs: previous?.lastWakeMs ?? 0 };
  writeFileSync(waiterFile, JSON.stringify(me), { mode: 0o600 });
  const deadline = startMs + daemon.readWakeMaxMs(process.env);

  for (;;) {
    const current = readWaiter(waiterFile);
    if (!current || current.pid !== me.pid || current.startMs !== me.startMs) return 0;
    if (Date.now() >= deadline) return 0;
    if (Date.now() - me.lastWakeMs >= WAKE_GAP_MS) {
      // Only the events that fit SUMMARY_BYTES are claimed, and all of them are written: a claimed event always reaches the session.
      const events = store.claimPending(cwd, sessionId, root, SUMMARY_BYTES);
      if (events.length > 0) {
        const summary = events.map((event) => event.summary).join('\n');
        process.stderr.write(`${await frame(`[omc pr-watch]\n${summary}`)}\n`);
        writeFileSync(waiterFile, JSON.stringify({ ...me, lastWakeMs: Date.now() }), { mode: 0o600 });
        return 2;
      }
    }
    await sleep(POLL_MS);
  }
}

try {
  process.exitCode = await run();
} catch (error) {
  // A wake that cannot run is silent: the events stay pending for the next session start.
  process.stderr.write(`[omc pr-watch] wake skipped: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 0;
}
