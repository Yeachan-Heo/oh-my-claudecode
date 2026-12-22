/* global process, fetch, AbortSignal */
/**
 * Optional relay of the crash journal to a Sentry project (opt-in: OMC_CRASH_LOG=1 and a DSN in OMC_CRASH_SENTRY_DSN).
 * The DSN is set by the operator; no DSN is written in the code. Without a DSN nothing is read, nothing is sent and no
 * connection is opened. Each unsent signature becomes one envelope with the sanitized report text; a sanitizer refusal
 * skips that signature. The time of a successful send goes into crash-index.json as relayed_at.
 *
 * session-start starts this file as a detached process (startCrashRelayInBackground), so the send does not use the
 * time budget of the hook. The same file runs as the detached process when invoked directly.
 */

import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { URL, fileURLToPath, pathToFileURL } from 'node:url';
import { CRASH_RULES, sanitizeCrashText } from './crash-sanitize.mjs';

const require = createRequire(import.meta.url);
const {
  crashLogDir,
  crashLogEnabled,
  crashReportBody,
  groupCrashRows,
  packageVersion,
  readCrashIndex,
  readCrashRows,
  writeCrashIndex,
} = require('./crash-log.cjs');

const SEND_TIMEOUT_MS = 5000;
// A claim older than this was left by a relay that stopped; the signature is then claimed again.
const CLAIM_STALE_MS = 10 * 60 * 1000;

/** { key, endpoint, dsn } from a Sentry DSN, or undefined when the text is not a usable DSN. */
export function parseDsn(raw) {
  if (!raw) return undefined;
  let url;
  let key;
  try {
    url = new URL(raw);
    key = decodeURIComponent(url.username);
  } catch {
    // Not a URL, or a malformed percent escape in the key: both mean no usable DSN.
    return undefined;
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || !url.username) return undefined;
  const segments = url.pathname.split('/').filter(Boolean);
  const projectId = segments.pop();
  if (!projectId) return undefined;
  const base = segments.length ? `/${segments.join('/')}` : '';
  return {
    key,
    dsn: raw,
    endpoint: `${url.protocol}//${url.host}${base}/api/${projectId}/envelope/`,
  };
}

function buildEnvelope(parsed, group, text, now) {
  const eventId = randomBytes(16).toString('hex');
  const sentAt = new Date(now).toISOString();
  const header = { event_id: eventId, sent_at: sentAt, dsn: parsed.dsn };
  const event = {
    event_id: eventId,
    timestamp: sentAt,
    level: 'error',
    logger: 'omc-crash',
    platform: 'other',
    message: text,
    release: packageVersion(),
    fingerprint: [group.signature],
    tags: { kind: group.kind, hook: group.hook, signature: group.signature },
    extra: { occurrences: group.count },
  };
  return `${JSON.stringify(header)}\n${JSON.stringify({ type: 'event' })}\n${JSON.stringify(event)}`;
}

// One relay per signature at a time: the claim file is created exclusively. Undefined when another relay holds it.
function claimSignature(dir, signature) {
  const file = join(dir, `${signature}.relay-claim`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 });
      return file;
    } catch (error) {
      if (error.code !== 'EEXIST') return undefined;
      let age;
      try {
        age = Date.now() - statSync(file).mtimeMs;
      } catch {
        continue;
      }
      if (age < CLAIM_STALE_MS) return undefined;
      rmSync(file, { force: true });
    }
  }
  return undefined;
}

async function postEnvelope(parsed, body) {
  const response = await fetch(parsed.endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-sentry-envelope',
      'x-sentry-auth': `Sentry sentry_version=7, sentry_key=${parsed.key}, sentry_client=omc-crash/${packageVersion()}`,
    },
    body,
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
}

/**
 * Sends the unsent signatures. Returns { sent, refused, reason? }. `reason` is set when nothing is attempted:
 * 'off' (switch off) or 'no-dsn'. A failed send stops the run with reason 'post-failed' and keeps the rest unsent.
 */
export async function relayCrashes({ env = process.env, rules = CRASH_RULES, now = Date.now(), post = postEnvelope } = {}) {
  if (!crashLogEnabled(env)) return { sent: 0, refused: 0, reason: 'off' };
  const parsed = parseDsn(env.OMC_CRASH_SENTRY_DSN);
  if (!parsed) return { sent: 0, refused: 0, reason: 'no-dsn' };

  const dir = crashLogDir(env);
  const index = readCrashIndex(dir);
  const rows = readCrashRows(dir);
  const unsent = groupCrashRows(rows, index).filter((group) => !index[group.signature]?.relayed_at);
  let sent = 0;
  let refused = 0;
  let reason;
  for (const group of unsent) {
    const claim = claimSignature(dir, group.signature);
    if (!claim) continue;
    try {
      // Read again under the claim: a relay that finished this signature meanwhile must not be repeated.
      if (readCrashIndex(dir)[group.signature]?.relayed_at) continue;
      const groupRows = rows.filter((row) => row.signature === group.signature);
      const sanitized = sanitizeCrashText(crashReportBody(group, groupRows), { env, rules });
      if (sanitized.refused) {
        refused += 1;
        continue;
      }
      try {
        await post(parsed, buildEnvelope(parsed, group, `signature: ${group.signature}\n${sanitized.text}`, now));
      } catch {
        reason = 'post-failed';
        break;
      }
      // Merge into the index as it is now: an issue_url written by `omc crash report` during the relay stays.
      const current = readCrashIndex(dir);
      writeCrashIndex(dir, { ...current, [group.signature]: { ...current[group.signature], relayed_at: new Date(now).toISOString() } });
      sent += 1;
    } finally {
      rmSync(claim, { force: true });
    }
  }
  return reason ? { sent, refused, reason } : { sent, refused };
}

/**
 * Starts the relay as a detached process when the switch is on and a DSN is set. Reads nothing itself; the process
 * decides what to send. Undefined when it does not start.
 */
export function startCrashRelayInBackground(env = process.env) {
  if (!crashLogEnabled(env) || !parseDsn(env.OMC_CRASH_SENTRY_DSN)) return undefined;
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
    detached: true,
    stdio: 'ignore',
    env,
    windowsHide: true,
  });
  child.on('error', () => {});
  child.unref();
  return child.pid;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  relayCrashes().then(() => process.exit(0), () => process.exit(0));
}
