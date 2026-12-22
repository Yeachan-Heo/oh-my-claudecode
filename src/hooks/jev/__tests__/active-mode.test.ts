/**
 * Jev active mode integration tests (issue #4208).
 *
 * Verify that when OMC_JEV=point:active or OMC_JEV=all:active, the judgment
 * point consumes the Jev answer instead of the heuristic twin, and the degrade
 * path (timeout) falls back to the twin.
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetJevResolverState } from '../resolver.js';
import { recordJudgment } from '../points.js';
import type { JevAnswer } from '../types.js';

const ENV_KEYS = [
  'TYPESAFE_API_KEY',
  'OMC_JEV',
  'OMC_JEV_PROFILE',
  'OMC_JEV_TIMEOUT_MS',
  'OMC_JEV_LOG_DIR',
  'OMC_JEV_ENDPOINT',
] as const;

let logDir = '';
const savedEnv: Record<string, string | undefined> = {};

beforeEach(async () => {
  resetJevResolverState();
  logDir = await mkdtemp(join(tmpdir(), 'jev-active-test-'));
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

// The model-routing questions are keyed by name; the resolver reads the answer of the first one ('model-tier').
function jevOk(answer: Partial<JevAnswer>): Response {
  return {
    ok: true,
    status: 200,
    json: async () => ({ answers: { 'model-tier': { type: 'choice', ...answer } } }),
  } as unknown as Response;
}

interface CapturedCall {
  url: string;
  init?: RequestInit;
}

function captureFetch(handler: () => Response): { fetchFn: typeof fetch; calls: CapturedCall[] } {
  const calls: CapturedCall[] = [];
  const fetchFn = (async (url: unknown, init?: unknown) => {
    calls.push({ url: url as string, init: init as RequestInit });
    return handler();
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}

async function readLog(): Promise<string> {
  return readFile(join(logDir, 'shadow.jsonl'), 'utf8');
}

describe('resolver non-blocking active wait', () => {
  it('non-blocking point in active mode waits for Jev answer', async () => {
    process.env.TYPESAFE_API_KEY = 'test-key';
    process.env.OMC_JEV = 'model-routing:active';
    const { fetchFn } = captureFetch(() => jevOk({ choice: 'opus' }));

    const result = await recordJudgment<{ tier: string }>('model-routing', {
      state: { tool_name: 'Task', subagent_type: 'executor', task: 'test' },
      twin: () => ({ tier: 'sonnet' }),
      mapHeuristic: (twinResult) => twinResult.tier,
      mapAnswer: (answer) => ({ tier: (answer.choice as string | undefined) ?? 'sonnet' }),
      fetchFn,
    });

    expect(result.mode).toBe('active');
    expect(result.source).toBe('jev');
    expect(result.answer.tier).toBe('opus');

    const line = JSON.parse(await readLog());
    expect(line.mode).toBe('active');
  });

  it('non-blocking active with timeout falls back to twin', async () => {
    process.env.TYPESAFE_API_KEY = 'test-key';
    process.env.OMC_JEV = 'model-routing:active';
    process.env.OMC_JEV_TIMEOUT_MS = '20';
    const fetchFn = (async () => new Promise<Response>(() => {})) as unknown as typeof fetch;

    const result = await recordJudgment<{ tier: string }>('model-routing', {
      state: { tool_name: 'Task', subagent_type: 'executor', task: 'test' },
      twin: () => ({ tier: 'sonnet' }),
      mapHeuristic: (twinResult) => twinResult.tier,
      mapAnswer: (answer) => ({ tier: (answer.choice as string | undefined) ?? 'haiku' }),
      fetchFn,
    });

    expect(result.mode).toBe('degraded');
    expect(result.source).toBe('twin');
    expect(result.answer.tier).toBe('sonnet');
  });
});

describe('active mode integration', () => {
  it('model-routing: active mode uses Jev choice over the tier heuristic and logs both', async () => {
    process.env.TYPESAFE_API_KEY = 'test-key';
    process.env.OMC_JEV = 'model-routing:active';
    const { fetchFn } = captureFetch(() => jevOk({ choice: 'opus' }));

    const result = await recordJudgment<{ tier: string }>('model-routing', {
      state: { tool_name: 'Task', subagent_type: 'executor', task: 'test' },
      twin: () => ({ tier: 'sonnet' }),
      mapHeuristic: (twinResult) => twinResult.tier,
      mapAnswer: (answer) => ({ tier: (answer.choice as string) || 'sonnet' }),
      fetchFn,
    });

    expect(result.mode).toBe('active');
    expect(result.source).toBe('jev');
    expect(result.answer.tier).toBe('opus');

    const line = JSON.parse(await readLog());
    expect(line.mode).toBe('active');
    expect(line.heuristic).toBe('sonnet');
    expect(line.jev.choice).toBe('opus');
  });
});
