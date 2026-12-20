import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resetJevResolverState, resolveJudgment, setJudgmentSessionId } from '../resolver.js';
import type { JevQuestions } from '../types.js';

const ENV_KEYS = ['TYPESAFE_API_KEY', 'OMC_JEV', 'OMC_JEV_LOG_DIR', 'OMC_JEV_QUIET', 'OMC_OFF_RECORD'] as const;
const SESSION = 'sess-off';
const QUESTIONS: JevQuestions = {
  route: { type: 'choice', criteria: { haiku: 'simple', sonnet: 'standard', opus: 'complex' } },
};

let logDir = '';
const savedEnv: Record<string, string | undefined> = {};

beforeEach(async () => {
  resetJevResolverState();
  logDir = await mkdtemp(join(tmpdir(), 'jev-off-record-test-'));
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.TYPESAFE_API_KEY = 'test-key';
  process.env.OMC_JEV = 'model-routing';
  process.env.OMC_JEV_LOG_DIR = logDir;
  process.env.OMC_JEV_QUIET = '1';
});

afterEach(async () => {
  setJudgmentSessionId(undefined);
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  await rm(logDir, { recursive: true, force: true });
});

/** A fetch that counts the calls it gets and answers every question. */
function countingFetch(): { fn: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const fn = (async (url: unknown) => {
    calls.push(String(url));
    return { ok: true, status: 200, json: async () => ({ answers: { route: { type: 'choice', choice: 'opus', confidence: 0.9 } } }) };
  }) as unknown as typeof fetch;
  return { fn, calls };
}

async function writeMarker(sessionId: string): Promise<void> {
  await mkdir(join(logDir, 'off-record'), { recursive: true });
  await writeFile(join(logDir, 'off-record', sessionId), '');
}

describe('off-record gate of the TS resolver', () => {
  it('an off-record session sends no request when the call carries no log context', async () => {
    process.env.OMC_OFF_RECORD = '1';
    await writeMarker(SESSION);
    setJudgmentSessionId(SESSION);
    const { fn, calls } = countingFetch();
    const result = await resolveJudgment({ point: 'model-routing', state: { task: 'x' }, questions: QUESTIONS, twin: () => 'sonnet', fetchFn: fn });
    expect(calls).toHaveLength(0);
    expect(result).toMatchObject({ source: 'twin', mode: 'off', answer: 'sonnet' });
  });

  it('control: the same call without the marker is sent', async () => {
    process.env.OMC_OFF_RECORD = '1';
    setJudgmentSessionId(SESSION);
    const { fn, calls } = countingFetch();
    await resolveJudgment({ point: 'model-routing', state: { task: 'x' }, questions: QUESTIONS, twin: () => 'sonnet', fetchFn: fn });
    expect(calls.length).toBeGreaterThan(0);
  });

  it('control: a marked session with the switch unset is sent', async () => {
    await writeMarker(SESSION);
    setJudgmentSessionId(SESSION);
    const { fn, calls } = countingFetch();
    await resolveJudgment({ point: 'model-routing', state: { task: 'x' }, questions: QUESTIONS, twin: () => 'sonnet', fetchFn: fn });
    expect(calls.length).toBeGreaterThan(0);
  });

  it('a call whose log context names the session is gated by that session', async () => {
    process.env.OMC_OFF_RECORD = '1';
    await writeMarker(SESSION);
    const { fn, calls } = countingFetch();
    await resolveJudgment({ point: 'model-routing', state: { task: 'x' }, questions: QUESTIONS, twin: () => 'sonnet', fetchFn: fn, logContext: { session_id: SESSION } });
    expect(calls).toHaveLength(0);
  });
});
