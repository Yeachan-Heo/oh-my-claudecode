#!/usr/bin/env node
/* global process, setTimeout */
// PR watch wake: a Stop hook with asyncRewake. It waits in the background and wakes the idle session with exit code 2 when
// (a) a message of an event rule targets this session (OMC_EVENT_WATCH=1), or (b) a watched PR bound to this session has a
// pending event (OMC_PR_WATCH=1). The text goes to stderr, which the host passes to Claude as a system reminder. Off unless
// one of the two switches is 1. Exits 0 at the end of its waits, when a newer waiter of the same session takes over, or at
// once for a session that does not own the events (ownsWatchEvents).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { readStdin } from './lib/stdin.mjs';
import { loadEnvelope } from './lib/context-text-loader.mjs';
import { joinWithin, ownsWatchEvents, prWatchRuleText } from './lib/pr-watch-inbox.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const POLL_MS = 5_000;
// At most one wake per session per minute; events that arrive sooner wait for the next claim.
const WAKE_GAP_MS = 60_000;
// Bytes of event summaries in one wake. Events that do not fit stay pending for the next wake; one event longer than this
// is cut to it and counts as delivered, so it does not block the queue.
const SUMMARY_BYTES = 600;
// How long a session with an event rule waits for its messages, counted from the start of the hook. hooks.json gives this hook
// 43200 s; the wait ends a minute before that, so the hook exits by itself.
const RULE_WAKE_MAX_MS = 43_140_000;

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

// The Claude Code process that started this hook (run.cjs passes its parent). Once it is gone the hook is orphaned, and it must
// not take a message that no session will read. Without the value the host is taken as alive.
function hostAlive(env) {
  const pid = Number(env.OMC_HOOK_RUNNER_PARENT_PID);
  if (!Number.isSafeInteger(pid) || pid <= 1) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Returns the exit code: 2 when a rule message or PR events woke the session, 0 otherwise. */
async function run() {
  const prWatch = process.env.OMC_PR_WATCH === '1';
  const eventWatch = process.env.OMC_EVENT_WATCH === '1';
  if (!prWatch && !eventWatch) return 0;
  let data = {};
  try {
    data = JSON.parse((await readStdin()) || '{}');
  } catch {
    // Without a payload the session cannot be identified; nothing to wait for.
    return 0;
  }
  // Only the user's session is woken: a subagent, a team worker or a headless run leaves the events pending, without waiting.
  if (!ownsWatchEvents(data)) return 0;
  // Checked before the waiter file is written, so an orphan cannot replace the waiter of a live session.
  if (!hostAlive(process.env)) return 0;
  const sessionId = String(data.session_id || data.sessionId || '');
  const cwd = data.cwd || process.cwd();
  // Rule messages are read from the inbox of the session they name, so a hook without a session id has none to read.
  const watchRules = eventWatch && sessionId !== '';
  const store = await import(pathToFileURL(join(HERE, '..', 'dist', 'features', 'pr-watch', 'store.js')).href);
  const daemon = await import(pathToFileURL(join(HERE, '..', 'dist', 'features', 'pr-watch', 'daemon.js')).href);
  const inbox = watchRules
    ? await import(pathToFileURL(join(HERE, '..', 'dist', 'features', 'event-rules', 'inbox.js')).href)
    : null;
  const root = store.prWatchRoot();
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const waiterFile = join(root, `waiter-${sessionId.replace(/[^A-Za-z0-9_-]/g, '_') || 'none'}.json`);
  const previous = readWaiter(waiterFile);
  const startMs = Date.now();
  const me = { pid: process.pid, startMs, lastWakeMs: previous?.lastWakeMs ?? 0 };
  writeFileSync(waiterFile, JSON.stringify(me), { mode: 0o600 });
  const prDeadline = startMs + daemon.readWakeMaxMs(process.env);
  const ruleDeadline = startMs + RULE_WAKE_MAX_MS;

  for (;;) {
    if (!hostAlive(process.env)) return 0;
    const current = readWaiter(waiterFile);
    if (!current || current.pid !== me.pid || current.startMs !== me.startMs) return 0;
    const now = Date.now();
    // The PR wait ends at its own limit. The rule wait goes on after that, while the session has a rule or a message waiting.
    const waitPr = prWatch && now < prDeadline;
    const waitRules =
      watchRules && now < ruleDeadline && (inbox.hasRuleFor(sessionId) || inbox.peekMessages(sessionId).length > 0);
    if (!waitPr && !waitRules) return 0;
    if (now - me.lastWakeMs >= WAKE_GAP_MS) {
      if (waitRules) {
        // The message is confirmed only after its text is on stderr: a crash before that repeats it, it is never lost.
        const [message] = inbox.peekMessages(sessionId);
        if (message) {
          process.stderr.write(`${await prWatchRuleText(message)}\n`);
          inbox.confirmMessages(sessionId, [message.id]);
          writeFileSync(waiterFile, JSON.stringify({ ...me, lastWakeMs: Date.now() }), { mode: 0o600 });
          return 2;
        }
      }
      if (waitPr) {
        const events = store.claimPending(cwd, sessionId, root, { maxBytes: SUMMARY_BYTES });
        if (events.length > 0) {
          const summary = joinWithin(events.map((event) => event.summary), SUMMARY_BYTES);
          process.stderr.write(`${await frame(`[omc pr-watch]\n${summary}`)}\n`);
          writeFileSync(waiterFile, JSON.stringify({ ...me, lastWakeMs: Date.now() }), { mode: 0o600 });
          return 2;
        }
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
