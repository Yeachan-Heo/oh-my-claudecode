/**
 * The one way the tuners call a model: scripts/provider/lib/claude-child.cjs (no tools, no hooks, no session on disk,
 * no --bare). Every call is checked against the switch, the pause, the daily limit and the call lock first, and it is
 * counted before it starts. The answer is masked before anyone writes it.
 */

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PAUSE_MS,
  acquireTunerLock,
  callsInDay,
  dailyCallLimit,
  readTunerState,
  releaseTunerLock,
  writeTunerState,
  type TunerName,
  type TunerState,
} from './state.js';

interface ProviderLib {
  runClaudeChild: (options: {
    env: NodeJS.ProcessEnv;
    role: string;
    model: string;
    prompt: string;
    maxTurns: number;
  }) => Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean; error: string | null }>;
  mask: (text: string) => string;
  failureClass: (input: { text?: string }) => string;
  FAILURE_CLASSES: { QUOTA: string };
}

// scripts/ is at the package root: three levels above this module in src or dist, one level above it in the bundle
// bridge/cli.cjs. Walk up to the first directory that has the helpers. Loaded per call, so a missing file fails one call.
function loadProviderLib(): ProviderLib {
  let dir = dirname(fileURLToPath(import.meta.url));
  while (!existsSync(join(dir, 'scripts', 'provider', 'lib', 'claude-child.cjs'))) {
    const parent = dirname(dir);
    if (parent === dir) throw new Error('scripts/provider/lib is not found above the tuner module');
    dir = parent;
  }
  const libDir = join(dir, 'scripts', 'provider', 'lib');
  const requireLib = createRequire(join(dir, 'package.json'));
  const claudeChild = requireLib(join(libDir, 'claude-child.cjs')) as Pick<ProviderLib, 'runClaudeChild'>;
  const redact = requireLib(join(libDir, 'redact.cjs')) as Pick<ProviderLib, 'mask'>;
  const failure = requireLib(join(libDir, 'failure-class.cjs')) as Pick<ProviderLib, 'failureClass'>;
  const vocab = requireLib(join(libDir, 'vocab.cjs')) as Pick<ProviderLib, 'FAILURE_CLASSES'>;
  return { ...claudeChild, ...redact, ...failure, ...vocab };
}

const TUNER_MODEL = 'haiku';

// The limit texts of a subscription login: the session, the weekly and the older wordings. failure-class.cjs counts only
// billing errors as quota, so these are checked here.
const SUBSCRIPTION_LIMIT = /hit your (?:session |weekly )?limit|(?:session|weekly) limit|reached your [^\n]{1,40}limit|usage limit|limit reached|rate_limit_error/i;

export type TunerRefusal = 'off' | 'paused' | 'limit' | 'busy' | 'failed' | 'quota';
export type TunerCall = { ok: true; text: string } | { ok: false; reason: TunerRefusal };

export function describeRefusal(reason: TunerRefusal): string {
  switch (reason) {
    case 'off': return 'tuner is off (run `omc tune on`)';
    case 'paused': return 'tuners paused after a provider limit error';
    case 'limit': return 'daily call limit reached';
    case 'busy': return 'another tuner call is running';
    case 'quota': return 'provider limit error: tuners paused for five hours';
    case 'failed': return 'model call failed';
  }
}

function refusalOf(state: TunerState, tuner: TunerName, now: number): TunerRefusal | null {
  if (state.mode !== 'on') return 'off';
  if (state.pausedUntil !== undefined && state.pausedUntil > now) return 'paused';
  if (callsInDay(state, tuner, now).length >= dailyCallLimit()) return 'limit';
  return null;
}

// The answer text of `claude --output-format json`, or null when the call failed or the answer is empty.
function answerText(result: { code: number | null; stdout: string; timedOut: boolean; error: string | null }): string | null {
  if (result.error || result.timedOut || result.code !== 0) return null;
  const last = String(result.stdout || '').trim().split('\n').pop() ?? '';
  let parsed: { is_error?: boolean; result?: unknown };
  try {
    parsed = JSON.parse(last);
  } catch {
    return null;
  }
  if (!parsed || parsed.is_error || typeof parsed.result !== 'string' || !parsed.result.trim()) return null;
  return parsed.result.trim();
}

/**
 * One model call of a tuner. `directory` is the working directory of the project.
 * A provider limit error pauses all tuners for five hours.
 */
export async function askTunerModel({
  directory,
  tuner,
  role,
  prompt,
  now = Date.now(),
}: {
  directory: string;
  tuner: TunerName;
  role: string;
  prompt: string;
  now?: number;
}): Promise<TunerCall> {
  const lock = acquireTunerLock(directory);
  if (!lock) return { ok: false, reason: 'busy' };
  try {
    const state = readTunerState(directory);
    const refusal = refusalOf(state, tuner, now);
    if (refusal) return { ok: false, reason: refusal };
    let lib: ProviderLib;
    try {
      lib = loadProviderLib();
    } catch {
      // A missing or broken helper fails this call only; the tuner that asked reports it and moves on.
      return { ok: false, reason: 'failed' };
    }

    // Counted before the call starts: a call that fails still uses the day's limit. The state is read again: the tuners write their own
    // entries of the same file outside this lock, and those must not be lost.
    const fresh = readTunerState(directory);
    writeTunerState(directory, {
      ...fresh,
      calls: { ...fresh.calls, [tuner]: [...callsInDay(fresh, tuner, now), now] },
    });

    const result = await lib.runClaudeChild({ env: process.env, role, model: TUNER_MODEL, prompt, maxTurns: 1 });
    const text = answerText(result);
    if (text === null) {
      const output = [result.stdout, result.stderr, result.error].filter(Boolean).join('\n');
      if (lib.failureClass({ text: output }) === lib.FAILURE_CLASSES.QUOTA || SUBSCRIPTION_LIMIT.test(output)) {
        writeTunerState(directory, { ...readTunerState(directory), pausedUntil: now + PAUSE_MS });
        return { ok: false, reason: 'quota' };
      }
      return { ok: false, reason: 'failed' };
    }
    return { ok: true, text: lib.mask(text) };
  } finally {
    releaseTunerLock(lock);
  }
}
