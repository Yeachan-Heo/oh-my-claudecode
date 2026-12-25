import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { recordIntentShadow } from '../jev-shadow.js';
import { resetJevResolverState } from '../../jev/index.js';
import type { JevAnswer, JevResponse } from '../../jev/index.js';

const ENV_KEYS = [
  'TYPESAFE_API_KEY',
  'OMC_JEV',
  'OMC_JEV_PROFILE',
  'OMC_JEV_TIMEOUT_MS',
  'OMC_JEV_MAX_REQUESTS',
  'OMC_JEV_EXCERPT_CHARS',
  'OMC_JEV_LOG_DIR',
  'OMC_JEV_ENDPOINT',
] as const;

const PROMPT = 'ralph fix the auth bug in src/auth/login.ts';
const INTENT_PROMPT = '/intent users report the export button does nothing on Safari';

let logDir = '';
const savedEnv: Record<string, string | undefined> = {};

beforeEach(async () => {
  resetJevResolverState();
  logDir = await mkdtemp(join(tmpdir(), 'jev-shadow-test-'));
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.OMC_JEV_LOG_DIR = logDir;
});

afterEach(async () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  await rm(logDir, { recursive: true, force: true });
});

function stubFetch(answer: Partial<JevAnswer>): { fetchFn: typeof fetch; calls: unknown[] } {
  const calls: unknown[] = [];
  const body = JSON.stringify({
    answers: { answer: { type: answer.noul !== undefined ? 'noul' : 'choice', ...answer } },
  } satisfies JevResponse);
  const fetchFn = (async (_url: unknown, init?: unknown) => {
    calls.push(init);
    return { ok: true, status: 200, json: async () => JSON.parse(body) } as unknown as Response;
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}

describe('keyword-detector shadow judgment points', () => {
  it('with a key set, retired intent writes no shadow line and makes no call', async () => {
    process.env.TYPESAFE_API_KEY = 'test-key-123';
    process.env.OMC_JEV = 'intent';
    const intent = stubFetch({ noul: false, confidence: 0.7 });

    const intentResult = await recordIntentShadow(INTENT_PROMPT, intent.fetchFn);

    expect(intentResult).toEqual({ answer: true, source: 'twin', mode: 'off' });
    expect(intent.calls).toHaveLength(0);
    await expect(readFile(join(logDir, 'shadow.jsonl'), 'utf8')).rejects.toThrow();
  });

  it('without a key, zero fetch calls and the twin answer is unchanged', async () => {
    delete process.env.TYPESAFE_API_KEY;
    process.env.OMC_JEV = 'intent';
    const intent = stubFetch({ noul: true });

    const intentResult = await recordIntentShadow(PROMPT, intent.fetchFn);

    expect(intentResult).toEqual({ answer: false, source: 'twin', mode: 'off' });
    expect(intent.calls).toHaveLength(0);
    await expect(readFile(join(logDir, 'shadow.jsonl'), 'utf8')).rejects.toThrow();
  });

  it('with OMC_JEV=off, zero fetch calls even with a key', async () => {
    process.env.TYPESAFE_API_KEY = 'test-key-123';
    process.env.OMC_JEV = 'off';
    const intent = stubFetch({ noul: true });

    const intentResult = await recordIntentShadow(PROMPT, intent.fetchFn);

    expect(intentResult.mode).toBe('off');
    expect(intent.calls).toHaveLength(0);
  });
});

describe('keyword-detector retired intent point', () => {
  beforeEach(() => {
    process.env.TYPESAFE_API_KEY = 'test-key-123';
  });

  it('ignores OMC_JEV=intent:active: no Jev call, twin answer, mode off', async () => {
    process.env.OMC_JEV = 'intent:active';
    const intent = stubFetch({ noul: true, confidence: 0.9 });

    const result = await recordIntentShadow(INTENT_PROMPT, intent.fetchFn);

    expect(result).toEqual({ answer: true, source: 'twin', mode: 'off' });
    expect(intent.calls).toHaveLength(0);
  });
});
