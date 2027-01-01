#!/usr/bin/env node
/* global process */
/**
 * StopFailure hook that sends the turn-failed alert: a chat message that a turn stopped on an API error, with the one-sentence
 * reason from scripts/lib/turn-failure.mjs. notify() sends it only when events.turn-failed is enabled. run.cjs starts this script
 * only when the gate turnFailedPreCheck (scripts/run.cjs) is open, so a session without it starts no process here. The script checks
 * the same gate first, so a direct run without it writes and sends nothing either.
 *
 * A Claude team worker gets its chat settings in OMC_WORKER_ALERT_ENV, a JSON object of variable names and string values (see
 * scripts/lib/worker-alert-env.cjs). The variables this process does not have yet are filled from it, then the variable is removed.
 * A malformed value is ignored.
 *
 * Sends nothing for an account worker (OMC_ACCOUNTS_WORKER_ID, whose alert is decided elsewhere), an off-record session or
 * OMC_NOTIFY=0 (both part of the gate). A repeat of the same key within 10 minutes is not sent. The key is OMC_TEAM_NAME, else the
 * session id, then the error code. The sent keys are kept in <global state>/state/turn-failed-notified.json as { key: epoch ms }; a key older than a
 * day is removed. The key is written before the alert is handed over, under a lock, so two hooks of one turn cannot both send.
 *
 * Input: the StopFailure JSON object on stdin. Output: none. Exit code 0 always. A time limit of 4 s ends the hook the same way.
 */

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFileSync, ensureDirSync, withStateFileLockAtPathSync } from './lib/atomic-write.mjs';
import { getGlobalOmcStatePath } from './lib/global-state-root.mjs';
import { dispatchNotificationAndHandOver } from './lib/notify-background.mjs';
import { offRecordMarkedSync } from './lib/off-record-gate.mjs';
import { readStdin } from './lib/stdin.mjs';
import { describeTurnFailure } from './lib/turn-failure.mjs';

// run.cjs holds the gate; the script loads it rather than keeping a second copy of the rule.
const require = createRequire(import.meta.url);
const { turnFailedPreCheck } = require('./run.cjs');
const { withWorkerAlertEnv } = require('./lib/worker-alert-env.cjs');
const SCRIPT_PATH = fileURLToPath(import.meta.url);

/** A repeat of the same key inside this window is not sent. */
const REPEAT_MS = 10 * 60_000;
/** Keys older than this are removed from the sent file. */
const KEEP_MS = 24 * 60 * 60_000;
/** The hook's own time limit, inside the 5 s hooks.json timeout. */
const TIME_LIMIT_MS = 4000;

/** The sent keys file: global state, so one file serves every project. */
const sentFile = () => getGlobalOmcStatePath('turn-failed-notified.json');

/** The sent keys as an object; a missing, unreadable or malformed file counts as none. */
function readSent(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Records `key` as sent at `now` and returns true, unless the key was sent within REPEAT_MS: then it returns false and writes
 * nothing. The read and the write share one lock. A lock that cannot be taken returns false, so nothing is sent twice.
 */
export function claimTurnFailedKey(file, key, now) {
  ensureDirSync(dirname(file));
  const result = withStateFileLockAtPathSync(`${file}.lock`, () => {
    const sent = readSent(file);
    for (const [name, at] of Object.entries(sent)) {
      if (typeof at !== 'number' || at > now || now - at > KEEP_MS) delete sent[name];
    }
    if (typeof sent[key] === 'number' && now - sent[key] < REPEAT_MS) return false;
    sent[key] = now;
    atomicWriteFileSync(file, JSON.stringify(sent));
    return true;
  }, true);
  return result.acquired === true && result.value === true;
}

/** Sends the turn-failed alert for one StopFailure payload, or nothing. Always returns 0. */
export async function main(stdin, env = process.env, now = Date.now()) {
  Object.assign(env, withWorkerAlertEnv(env));
  delete env.OMC_WORKER_ALERT_ENV;
  if (turnFailedPreCheck(SCRIPT_PATH, env) === 0) return 0;
  let data;
  try {
    data = JSON.parse(stdin);
  } catch {
    return 0;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 0;
  if (data.hook_event_name !== 'StopFailure') return 0;
  const sessionId = typeof data.session_id === 'string' ? data.session_id : '';
  if (offRecordMarkedSync(sessionId, env)) return 0;

  const described = describeTurnFailure(data);
  // A reset time the message does not name: the one the payload carries (a run that is not resumed, see provider-worker.cjs).
  const fallbackReset = typeof data.reset === 'string' ? data.reset.trim() : '';
  const sentence = described.reset === null && fallbackReset !== ''
    ? `Turn stopped: ${described.reason}, resets ${fallbackReset}.`
    : described.sentence;
  const scope = String(env.OMC_TEAM_NAME ?? '').trim() || sessionId;
  if (!claimTurnFailedKey(sentFile(), `${scope}:${described.code ?? ''}`, now)) return 0;
  await dispatchNotificationAndHandOver('turn-failed', {
    sessionId,
    projectPath: typeof data.cwd === 'string' ? data.cwd : undefined,
    profileName: env.OMC_NOTIFY_PROFILE,
    reason: sentence,
    ...(data.stream_deferred === true ? { streamDeferred: true } : {}),
  });
  return 0;
}

/* istanbul ignore next */
if (process.argv[1] && /turn-failed-notify\.mjs$/.test(process.argv[1])) {
  setTimeout(() => process.exit(0), TIME_LIMIT_MS).unref();
  readStdin()
    .catch(() => '')
    .then((stdin) => main(stdin))
    .then(
      () => process.exit(0),
      () => process.exit(0),
    );
}
