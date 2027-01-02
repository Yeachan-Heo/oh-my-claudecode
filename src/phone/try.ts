/**
 * A trial call without a phone line (`omc phone try`). scripts/phone/try_call.py plays a caller in a LiveKit room and
 * talks to the full session: no SIP participant is created and no number is dialed. The trial has its own session
 * (omc-phone-try), its own session folder, its own bridge inbox, its own launcher and its own coordinator key, so the
 * phone's bridge, its session and its permission desk are never used. The session must refuse Edit, Write and
 * NotebookEdit: a trial refuses to start while the session settings do not deny them. No owner answers in a trial, so
 * each permission request of its session is refused at once.
 */
import { execFile } from 'node:child_process';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../lib/atomic-write.js';
import { acquireFileLockSync, releaseFileLockSync } from '../lib/file-lock.js';
import { isExternalLLMDisabled } from '../lib/security-config.js';
import { SESSION_WAITS } from './call.js';
import { readPhoneConfig, type PhoneConfig, type PhoneModel } from './config.js';
import { bridgeAccess } from './drivers/bridge-access.js';
import { keysForLivekit } from './livekit.js';
import { writeRuntimeFile } from './python-env.js';
import { phonePaths } from './paths.js';
import { callActive, venvPythonOf, voiceEnvironment, voiceVersionDir } from './process.js';
import { coordinatorPermissions, phoneSessionKey, type PermissionPort, type PermissionRequest } from './permissions.js';
import { readSecrets, secretsForModel } from './secrets.js';
import type { DriverContext, NotReadyReason, SessionDriver } from './session-driver.js';
import { buildSessionSettings } from './session-settings.js';

export const TRY_SESSION_NAME = 'omc-phone-try';
/** Tools the trial session must not run: a trial listens and answers, and does not edit. */
export const TRY_REFUSED_TOOLS = ['Edit', 'Write', 'NotebookEdit'] as const;
/** The keys every trial needs: LiveKit carries the room, OpenAI transcribes, Fish speaks the caller and the answers. */
const TRIAL_KEYS = ['LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET', 'OPENAI_API_KEY', 'FISH_API_KEY'] as const;
const RESULT_PREFIX = 'WYNIK ';
/** Seven turns, each up to 90 s for an answer, with the waits of the caller: this bounds a whole trial. */
const TRIAL_TIMEOUT_MS = 20 * 60_000;
const HINT_LIMIT = 300;
const LOCK_FILE = 'try.lock';
const EXTERNAL_HINT = 'External models are disabled for OMC. The trial uses OpenAI and Fish Audio.';
/** How often a trial looks for permission requests of its session. Each one is refused at the next look. */
const REFUSAL_POLL_MS = 500;
/** A trial has no owner on a call to ask, so every permission request of its session is refused with this reason. */
const TRIAL_REFUSAL =
  'A trial has no owner on a call to ask, so this action was refused. A trial refuses every action that needs permission.';

export interface TrialSummary {
  /** Turns of the trial, answered or not. */
  turns: number;
  silence_median_ms: number | null;
  silence_p90_ms: number | null;
  silence_max_ms: number | null;
  unanswered: number;
}

export type TryReason =
  | NotReadyReason
  | 'locked'
  | 'active'
  | 'external_disabled'
  | 'keys_missing'
  | 'no_write_ban'
  | 'not_installed'
  | 'run_failed';

export type TryResult = { ok: true; summary: TrialSummary } | { ok: false; reason: TryReason; hint: string };

type Refusal = Extract<TryResult, { ok: false }>;

function refuse(reason: TryReason, hint: string): Refusal {
  return { ok: false, reason, hint };
}

/** The trial's bridge inbox, apart from the phone's: a trial never reaches a call. */
export function tryBridgeDir(): string {
  return join(phonePaths().runDir, 'try-bridge');
}

/** The trial's session folder, apart from the phone's: its instruction never replaces the phone's. */
export function trySessionDir(): string {
  return join(phonePaths().root, 'session-try');
}

/** The trial's launcher: the phone's launcher with the trial's bridge inbox. */
export function tryLauncher(): string {
  return join(phonePaths().root, 'bin', 'omc-phone-try-bridge');
}

/**
 * The bridge access of the trial session: the phone's access, plus the write tools the session must refuse. The driver of
 * the trial (createClaudeDriver) takes this access, so the settings it writes are the ones runTrial checks.
 */
export function tryAccess(ctx: DriverContext) {
  return { ...bridgeAccess(ctx), deny: [...TRY_REFUSED_TOOLS] };
}

/** The keys a trial of `model` needs, as config.py reads them: the trial's keys, and the Anthropic key for claude-api. */
function trialKeysOf(model: PhoneModel): readonly string[] {
  return model === 'claude-api' ? [...TRIAL_KEYS, 'ANTHROPIC_API_KEY'] : TRIAL_KEYS;
}

function tryContext(config: PhoneConfig): DriverContext {
  return {
    sessionName: TRY_SESSION_NAME,
    sessionDir: trySessionDir(),
    bridgeDir: tryBridgeDir(),
    bridgeCommand: tryLauncher(),
    config,
    env: process.env,
    purpose: 'try',
  };
}

/**
 * Runs one trial under the trial lock. Refused while a phone call is in progress, while the settings lack the write ban,
 * and while another trial runs. The session must be waiting before the caller speaks; a refusal says why and calls nobody.
 */
export async function runTrial(driver: SessionDriver, options: { questions?: string } = {}): Promise<TryResult> {
  if (isExternalLLMDisabled()) return refuse('external_disabled', EXTERNAL_HINT);
  if (callActive()) return refuse('active', 'A call is in progress. Run the trial after it ends.');

  const config = readPhoneConfig();
  const keys = keysForLivekit(config.livekitUrl, secretsForModel(config.model, readSecrets()));
  const missing: string[] = trialKeysOf(config.model).filter((name) => !keys[name]);
  if (!config.livekitUrl) missing.push('LIVEKIT_URL');
  if (missing.length > 0) return refuse('keys_missing', `Missing settings: ${missing.join(', ')}. Run omc phone setup.`);

  const ctx = tryContext(config);
  const { permissions } = buildSessionSettings(ctx, tryAccess(ctx));
  const unrefused = TRY_REFUSED_TOOLS.filter((tool) => !permissions.deny.includes(tool));
  if (unrefused.length > 0) {
    return refuse(
      'no_write_ban',
      `The trial session does not refuse ${unrefused.join(', ')}. The session settings must deny them.`,
    );
  }

  const paths = phonePaths();
  mkdirSync(paths.runDir, { recursive: true, mode: 0o700 });
  const lock = acquireFileLockSync(join(paths.runDir, LOCK_FILE));
  if (lock === null) return refuse('locked', 'Another trial is running. Try again in a moment.');
  try {
    return await trialLocked(driver, config, keys, options.questions);
  } finally {
    releaseFileLockSync(lock);
  }
}

async function trialLocked(
  driver: SessionDriver,
  config: PhoneConfig,
  keys: Record<string, string>,
  questions: string | undefined,
): Promise<TryResult> {
  let dir: string;
  try {
    dir = voiceVersionDir();
  } catch (error) {
    return refuse('not_installed', errorText(error));
  }
  writeTryLauncher(dir);
  mkdirSync(tryBridgeDir(), { recursive: true, mode: 0o700 });
  writeRuntimeFile(config);

  const readiness = await driver.ensureWaiting(tryContext(config), SESSION_WAITS);
  if (!readiness.ok) return refuse(readiness.reason, readiness.hint);
  return runTrialProcess(dir, config, keys, questions);
}

/**
 * Writes the trial's launcher. Like the phone's launcher it runs bridge.py of this version, but with the trial's bridge
 * inbox, so the trial session answers in its own inbox.
 */
function writeTryLauncher(dir: string): void {
  const body = [
    '#!/bin/sh',
    `export OMC_PHONE_BRIDGE_DIR=${shellQuote(tryBridgeDir())}`,
    `export OMC_PHONE_RUNTIME=${shellQuote(phonePaths().runtimeFile)}`,
    `exec ${shellQuote(venvPythonOf(dir))} ${shellQuote(join(dir, 'bridge.py'))} "$@"`,
    '',
  ].join('\n');
  mkdirSync(dirname(tryLauncher()), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(tryLauncher(), body);
  chmodSync(tryLauncher(), 0o700);
}

/**
 * Runs try_call.py with the environment of the voice process (its keys are those of the model), and the trial's bridge
 * inbox. The trial never gets the incoming PIN of the phone.
 */
function runTrialProcess(
  dir: string,
  config: PhoneConfig,
  keys: Record<string, string>,
  questions: string | undefined,
): Promise<TryResult> {
  const env = voiceEnvironment(config, keys, phonePaths(), process.env);
  delete env.OMC_PHONE_INCOMING_PIN;
  env.OMC_PHONE_BRIDGE_DIR = tryBridgeDir();
  const args = [join(dir, 'try_call.py'), ...(questions === undefined ? [] : ['--questions', questions])];
  return new Promise((resolve) => {
    // The trial has no permission desk: nobody answers its requests, so each one is refused while the trial runs.
    const port = coordinatorPermissions(phoneSessionKey('try'));
    refuseOpenRequests(port);
    const refusals = setInterval(() => refuseOpenRequests(port), REFUSAL_POLL_MS);
    execFile(
      venvPythonOf(dir),
      args,
      { cwd: dir, env, timeout: TRIAL_TIMEOUT_MS, windowsHide: true },
      (error, stdout, stderr) => {
        clearInterval(refusals);
        if (error) {
          const last = stderr.trim().split('\n').pop() ?? '';
          resolve(refuse('run_failed', redact(last, keys) || 'The trial did not run.'));
          return;
        }
        const lines = stdout.split('\n').filter((line) => line.startsWith(RESULT_PREFIX));
        const summary = lines.length === 0 ? null : parseSummary(lines[lines.length - 1].slice(RESULT_PREFIX.length));
        resolve(summary === null ? refuse('run_failed', 'The trial did not print a result.') : { ok: true, summary });
      },
    );
  });
}

/** Refuses every open permission request of the trial's session at once. A failed read leaves them for the next look. */
function refuseOpenRequests(port: PermissionPort): void {
  let requests: PermissionRequest[];
  try {
    requests = port.list();
  } catch {
    return;
  }
  for (const request of requests) {
    try {
      port.decide(request.requestId, false, TRIAL_REFUSAL);
    } catch {
      // The gate has its own answer for this request: it expired or was decided already.
    }
  }
}

/** The summary line of try_call.py, checked field by field. A malformed line is no result. */
function parseSummary(text: string): TrialSummary | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  const nullableNumber = (x: unknown): x is number | null => x === null || typeof x === 'number';
  if (
    typeof v.turns !== 'number' ||
    typeof v.unanswered !== 'number' ||
    !nullableNumber(v.silence_median_ms) ||
    !nullableNumber(v.silence_p90_ms) ||
    !nullableNumber(v.silence_max_ms)
  ) {
    return null;
  }
  return {
    turns: v.turns,
    silence_median_ms: v.silence_median_ms,
    silence_p90_ms: v.silence_p90_ms,
    silence_max_ms: v.silence_max_ms,
    unanswered: v.unanswered,
  };
}

function redact(text: string, keys: Record<string, string>): string {
  let out = text;
  for (const value of Object.values(keys)) {
    if (value.length > 0) out = out.split(value).join('[redacted]');
  }
  return out.slice(0, HINT_LIMIT);
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, HINT_LIMIT) : 'unknown error';
}
