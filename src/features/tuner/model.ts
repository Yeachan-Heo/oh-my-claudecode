/**
 * The one way the tuners call a model: scripts/provider/lib/claude-child.cjs (no tools, no hooks, no session on disk,
 * no --bare). Every call is checked against the switch, the pause, the daily limit and the call lock first, and it is
 * counted before it starts. The answer is masked before anyone writes it.
 */

import { createRequire } from 'node:module';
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

const requireFromHere = createRequire(import.meta.url);
const { runClaudeChild } = requireFromHere('../../../scripts/provider/lib/claude-child.cjs') as {
  runClaudeChild: (options: {
    env: NodeJS.ProcessEnv;
    role: string;
    model: string;
    prompt: string;
    maxTurns: number;
  }) => Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean; error: string | null }>;
};
const { mask } = requireFromHere('../../../scripts/provider/lib/redact.cjs') as { mask: (text: string) => string };
const { failureClass } = requireFromHere('../../../scripts/provider/lib/failure-class.cjs') as {
  failureClass: (input: { text?: string }) => string;
};
const { FAILURE_CLASSES } = requireFromHere('../../../scripts/provider/lib/vocab.cjs') as {
  FAILURE_CLASSES: { QUOTA: string };
};

const TUNER_MODEL = 'haiku';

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

    // Counted before the call starts: a call that fails still uses the day's limit.
    writeTunerState(directory, {
      ...state,
      calls: { ...state.calls, [tuner]: [...callsInDay(state, tuner, now), now] },
    });

    const result = await runClaudeChild({ env: process.env, role, model: TUNER_MODEL, prompt, maxTurns: 1 });
    const text = answerText(result);
    if (text === null) {
      const failure = failureClass({ text: [result.stdout, result.stderr, result.error].filter(Boolean).join('\n') });
      if (failure === FAILURE_CLASSES.QUOTA) {
        writeTunerState(directory, { ...readTunerState(directory), pausedUntil: now + PAUSE_MS });
        return { ok: false, reason: 'quota' };
      }
      return { ok: false, reason: 'failed' };
    }
    return { ok: true, text: mask(text) };
  } finally {
    releaseTunerLock(lock);
  }
}
