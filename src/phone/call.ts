/**
 * Placing a call from OMC. One call at a time, under a file lock. A call is refused while another is in progress, while
 * the voice process is down, and after HOURLY_LIMIT calls from a session agent within the last hour. The session is
 * checked before the number is dialed. A missed call whose session cannot answer is still dialed, and the owner hears
 * the reason. Refused calls are not counted.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteJsonSync } from '../lib/atomic-write.js';
import { acquireFileLockSync, releaseFileLockSync } from '../lib/file-lock.js';
import { isExternalLLMDisabled } from '../lib/security-config.js';
import { readPhoneConfig, type PhoneConfig } from './config.js';
import { keysForLivekit } from './livekit.js';
import { phonePaths } from './paths.js';
import {
  callActive,
  callDriverContext,
  childBaseEnvironment,
  venvPythonOf,
  voiceRunning,
  voiceVersionDir,
} from './process.js';
import { writeRuntimeFile } from './python-env.js';
import { readSecrets } from './secrets.js';
import type { NotReadyReason, SessionDriver } from './session-driver.js';

export type CallSource = 'cli' | 'agent' | 'missed-call';

export type CallResult = { ok: true } | { ok: false; reason: NotReadyReason | 'locked' | 'active' | 'voice_down' | 'hour_limit' | 'dial_failed' | 'external_disabled'; hint: string };

/** Calls per hour that count against the limit. A refused call does not count. */
const HOURLY_LIMIT = 10;
const HOUR_MS = 3_600_000;
/** Calls from a missed-call receiver join this set once the receiver counts its calls here. */
const COUNTED_SOURCES: ReadonlySet<CallSource> = new Set<CallSource>(['agent']);
/** The waits of a call: a live session has 120 s to come back to the phone, a new one 60 s to start. */
export const SESSION_WAITS = { liveMs: 120_000, startMs: 60_000 } as const;
const DIAL_TIMEOUT_MS = 120_000;
const HINT_LIMIT = 300;

const EXTERNAL_HINT = 'External models are disabled for OMC. The phone uses OpenAI and Fish Audio.';

type Refusal = Extract<CallResult, { ok: false }>;

function refuse(reason: Refusal['reason'], hint: string): Refusal {
  return { ok: false, reason, hint };
}

/**
 * Places one call under the call lock. `source` says who asked: a CLI user, a session agent (counted against the hourly
 * limit), or a missed call, which hears the reason when the session cannot answer.
 */
export async function placeCall(driver: SessionDriver, o: { source: CallSource }): Promise<CallResult> {
  const paths = phonePaths();
  mkdirSync(paths.runDir, { recursive: true, mode: 0o700 });
  const lock = acquireFileLockSync(paths.callLockFile);
  if (lock === null) return refuse('locked', 'Another call is being placed. Try again in a moment.');
  try {
    return await placeLocked(driver, o.source);
  } finally {
    releaseFileLockSync(lock);
  }
}

async function placeLocked(driver: SessionDriver, source: CallSource): Promise<CallResult> {
  if (isExternalLLMDisabled()) return refuse('external_disabled', EXTERNAL_HINT);
  if (callActive()) return refuse('active', 'A call is in progress.');
  if (!voiceRunning()) return refuse('voice_down', 'The voice process is not running. Run omc phone start.');
  if (COUNTED_SOURCES.has(source) && recentCalls(Date.now()).length >= HOURLY_LIMIT) {
    return refuse('hour_limit', `The limit of ${HOURLY_LIMIT} calls an hour from the session agent is reached. Try again later.`);
  }

  const config = readPhoneConfig();
  const keys = keysForLivekit(config.livekitUrl, readSecrets());
  if (!config.livekitUrl || !keys.LIVEKIT_API_KEY || !keys.LIVEKIT_API_SECRET) {
    return refuse('dial_failed', 'LiveKit is not set up. Run omc phone setup.');
  }
  // The runtime file is written from calls.json before any dial below, so a changed setting reaches the next call.
  writeRuntimeFile(config);
  const readiness = await driver.ensureWaiting(callDriverContext(config), SESSION_WAITS);
  if (!readiness.ok) {
    if (source === 'missed-call') await dial(config, keys, readiness.reason);
    return refuse(readiness.reason, readiness.hint);
  }

  // Counted before the dial starts: a dial that fails after the number was tried still used the line.
  if (COUNTED_SOURCES.has(source)) recordCall(Date.now());
  return dial(config, keys);
}

/** Calls counted within the last hour. A missing or unreadable file counts as none. */
function recentCalls(now: number): number[] {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(phonePaths().hourlyCountFile, 'utf8'));
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  return value.filter((time): time is number => typeof time === 'number' && now - time < HOUR_MS);
}

function recordCall(now: number): void {
  atomicWriteJsonSync(phonePaths().hourlyCountFile, [...recentCalls(now), now], undefined, undefined, true);
}

/**
 * Runs dial.py. The keys reach it through its environment only; a notice makes the agent say the reason instead of a
 * conversation. Errors show the last line of its output with the keys removed.
 */
function dial(config: PhoneConfig, keys: Record<string, string>, notice?: NotReadyReason): Promise<CallResult> {
  const dir = voiceVersionDir();
  const env = {
    ...childBaseEnvironment(process.env),
    LIVEKIT_URL: config.livekitUrl,
    LIVEKIT_API_KEY: keys.LIVEKIT_API_KEY ?? '',
    LIVEKIT_API_SECRET: keys.LIVEKIT_API_SECRET ?? '',
  };
  const args = [join(dir, 'dial.py'), ...(notice === undefined ? [] : ['--notice', notice])];
  return new Promise((resolve) => {
    execFile(venvPythonOf(dir), args, { cwd: dir, env, timeout: DIAL_TIMEOUT_MS, windowsHide: true }, (error, _stdout, stderr) => {
      if (!error) {
        resolve({ ok: true });
        return;
      }
      const last = stderr.trim().split('\n').pop() ?? '';
      const hint = redact(last, keys) || 'The call did not start.';
      resolve(refuse('dial_failed', hint));
    });
  });
}

function redact(text: string, keys: Record<string, string>): string {
  let out = text;
  for (const value of Object.values(keys)) {
    if (value.length > 0) out = out.split(value).join('[redacted]');
  }
  return out.slice(0, HINT_LIMIT);
}
