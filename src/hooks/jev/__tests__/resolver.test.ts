import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetJevResolverState, resolveJudgment } from '../resolver.js';
import type { JevAnswer, JevQuestions } from '../types.js';

const ENV_KEYS = [
  'TYPESAFE_API_KEY',
  'OMC_JEV',
  'OMC_JEV_PROFILE',
  'OMC_JEV_TIMEOUT_MS',
  'OMC_JEV_MAX_REQUESTS',
  'OMC_JEV_EXCERPT_CHARS',
  'OMC_JEV_EXCERPT_CHARS_MODEL_ROUTING',
  'OMC_JEV_EXCERPT_CHARS_LOOP_CONTINUATION',
  'OMC_JEV_EXCERPT_CHARS_TASK_SIZE',
  'OMC_JEV_EXCERPT_CHARS_SKILL_TRIGGER',
  'OMC_JEV_EXCERPT_CHARS_INTENT',
  'OMC_JEV_EXCERPT_CHARS_LEARNER_EXTRACTION',
  'OMC_JEV_LOG_DIR',
  'OMC_JEV_ENDPOINT',
  // The opt-in shared breaker and limit read the machine's real state when these are set in the shell that runs the tests.
  'OMC_JEV_BREAKER',
  'OMC_JEV_BREAKER_DIR',
  'OMC_JEV_MAX_RPM',
  'OMC_JEV_MODEL',
  'OMC_JEV_COMPACT_PRIVATE_PATHS',
  'OMC_JEV_QUIET',
] as const;

const QUESTIONS: JevQuestions = {
  route: { type: 'choice', criteria: { haiku: 'simple', sonnet: 'standard', opus: 'complex' } },
};

const TWIN = 'sonnet';

let logDir = '';
const savedEnv: Record<string, string | undefined> = {};

beforeEach(async () => {
  resetJevResolverState();
  logDir = await mkdtemp(join(tmpdir(), 'jev-test-'));
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  // Strict opt-in (owner review of #4058): a key alone enables nothing;
  // tests that need a point opt in explicitly. Default here = the four enabled points.
  process.env.OMC_JEV = 'skill-trigger,loop-continuation,model-routing,context-pruning';
  process.env.OMC_JEV_LOG_DIR = logDir;
});

afterEach(async () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  await rm(logDir, { recursive: true, force: true });
});

function jevOk(answer: Partial<JevAnswer>): Response {
  return { ok: true, status: 200, json: async () => ({ answers: { route: { type: 'choice', ...answer } } }) } as unknown as Response;
}

function httpErrorResponse(): Response {
  return { ok: false, status: 500, json: async () => ({}) } as unknown as Response;
}

describe('OMC_JEV_PROFILE with a value that names no known profile', () => {
  beforeEach(() => {
    delete process.env.OMC_JEV;
    process.env.TYPESAFE_API_KEY = 'test-key';
    process.env.OMC_JEV_PROFILE = 'minimal';
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** The calls of console.error that carry the profile warning. */
  function warningsOf(spy: { mock: { calls: unknown[][] } }): unknown[][] {
    return spy.mock.calls.filter((call) => String(call[0]).includes('OMC_JEV_PROFILE'));
  }

  const judge = () => resolveJudgment({ point: 'model-routing', state: {}, questions: QUESTIONS, twin: () => TWIN });

  it('is ignored, with one line on stderr however many calls read it', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await judge()).mode).toBe('off');
    expect((await judge()).mode).toBe('off');
    expect(warningsOf(spy)).toEqual([['[jev] OMC_JEV_PROFILE is not a known profile (evidenced, all-shadow): ignored']]);
  });

  it.each([
    ['equal to the key', 'test-key'],
    ['holding the key', 'minimal-test-key'],
  ])('prints no part of the value when the profile is %s', async (_case, profile) => {
    process.env.OMC_JEV_PROFILE = profile;
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await judge();
    expect(warningsOf(spy)).toEqual([['[jev] OMC_JEV_PROFILE is not a known profile (evidenced, all-shadow): ignored']]);
    expect(spy.mock.calls.map((call) => String(call[0])).join('\n')).not.toContain('test-key');
  });

  it.each([
    ['OMC_JEV_QUIET=1', () => { process.env.OMC_JEV_QUIET = '1'; }],
    ['OMC_JEV_QUIET with surrounding blanks', () => { process.env.OMC_JEV_QUIET = ' 1 '; }],
    ['no key', () => { delete process.env.TYPESAFE_API_KEY; }],
    ['OMC_JEV=off', () => { process.env.OMC_JEV = 'off'; }],
  ])('prints nothing with %s', async (_case, setup) => {
    setup();
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await judge();
    expect(warningsOf(spy)).toEqual([]);
  });

  it('prints nothing for a known profile', async () => {
    process.env.OMC_JEV_PROFILE = 'evidenced';
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await judge();
    expect(warningsOf(spy)).toEqual([]);
  });
});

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

function call(args: { point: string; state?: unknown; mode?: 'shadow' | 'active'; blocking?: boolean; fetchFn?: typeof fetch; twin?: () => unknown; mapAnswer?: (a: JevAnswer) => unknown }) {
  return resolveJudgment({
    point: args.point,
    state: args.state ?? { prompt: 'hi' },
    questions: QUESTIONS,
    twin: args.twin ?? ((): typeof TWIN => TWIN),
    mapAnswer: args.mapAnswer,
    mode: args.mode,
    blocking: args.blocking,
    fetchFn: args.fetchFn,
  });
}

describe('resolveJudgment', () => {
  it('returns the twin with zero HTTP calls when TYPESAFE_API_KEY is absent', async () => {
    const { fetchFn, calls } = captureFetch(() => jevOk({ choice: 'opus' }));
    const result = await call({ point: 'model-routing', fetchFn });
    expect(result).toEqual({ answer: TWIN, source: 'twin', mode: 'off' });
    expect(calls).toHaveLength(0);
  });

  it('in shadow mode the twin decides and one comparison line is logged', async () => {
    process.env.TYPESAFE_API_KEY = 'test-key';
    const { fetchFn, calls } = captureFetch(() => jevOk({ choice: 'opus', confidence: 0.9 }));
    const result = await call({ point: 'model-routing', fetchFn });
    expect(result).toEqual({ answer: TWIN, source: 'twin', mode: 'shadow' });
    expect(calls).toHaveLength(1);
    const line = JSON.parse(await readLog());
    expect(line).toMatchObject({
      point: 'model-routing',
      mode: 'shadow',
      heuristic: TWIN,
      jev: { type: 'choice', choice: 'opus', confidence: 0.9 },
      confidence: 0.9,
    });
    expect(typeof line.ts).toBe('string');
    expect(Number.isFinite(new Date(line.ts).getTime())).toBe(true);
    expect(typeof line.durationMs).toBe('number');
  });

  it('in active mode Jev decides, mapAnswer maps the answer, and the twin is preserved in the log', async () => {
    process.env.TYPESAFE_API_KEY = 'test-key';
    const { fetchFn } = captureFetch(() => jevOk({ choice: 'opus', confidence: 0.95 }));
    const result = await call({
      point: 'model-routing',
      mode: 'active',
      fetchFn,
      mapAnswer: (a) => ({ tier: a.choice ?? '' }),
    });
    expect(result).toEqual({ answer: { tier: 'opus' }, source: 'jev', mode: 'active' });
    const line = JSON.parse(await readLog());
    expect(line.mode).toBe('active');
    expect(line.heuristic).toEqual(TWIN);
  });

  it('OMC_JEV=off disables even with a key, and beats a forced mode override', async () => {
    process.env.TYPESAFE_API_KEY = 'test-key';
    process.env.OMC_JEV = 'off';
    const { fetchFn, calls } = captureFetch(() => jevOk({ choice: 'x' }));
    const result = await call({ point: 'model-routing', mode: 'active', fetchFn });
    expect(result).toEqual({ answer: TWIN, source: 'twin', mode: 'off' });
    expect(calls).toHaveLength(0);
    await expect(readLog()).rejects.toThrow();
  });

  it('strict opt-in: a key with OMC_JEV unset sends nothing anywhere', async () => {
    process.env.TYPESAFE_API_KEY = 'test-key';
    // OMC_JEV deliberately unset (beforeEach default removed).
    delete process.env.OMC_JEV;
    const { fetchFn, calls } = captureFetch(() => jevOk({ choice: 'x' }));
    const result = await call({ point: 'model-routing', fetchFn });
    expect(result).toEqual({ answer: TWIN, source: 'twin', mode: 'off' });
    expect(calls).toHaveLength(0);
    await expect(readLog()).rejects.toThrow();
  });

  it('OMC_JEV=<points> opt-in enables only listed points', async () => {
    process.env.TYPESAFE_API_KEY = 'test-key';
    process.env.OMC_JEV = 'skill-trigger';
    const { fetchFn, calls } = captureFetch(() => jevOk({ choice: 'x' }));
    const enabled = await call({ point: 'skill-trigger', fetchFn });
    expect(enabled.mode).toBe('shadow');
    // Retired (#5039): an OMC_JEV entry naming intent does not enable it.
    const retired = await call({ point: 'intent', fetchFn });
    expect(retired.mode).toBe('off');
    const disabled = await call({ point: 'loop-continuation', fetchFn });
    expect(disabled.mode).toBe('off');
    expect(calls).toHaveLength(1);
  });

  it('degrades to the twin on timeout and logs a degraded comparison', async () => {
    process.env.TYPESAFE_API_KEY = 'test-key';
    process.env.OMC_JEV_TIMEOUT_MS = '20';
    const fetchFn = (async () => new Promise<Response>(() => {})) as unknown as typeof fetch;
    const result = await call({ point: 'model-routing', fetchFn });
    expect(result).toEqual({ answer: TWIN, source: 'twin', mode: 'degraded' });
    const line = JSON.parse(await readLog());
    expect(line.mode).toBe('degraded');
    expect(line.jev).toBeNull();
    expect(line.heuristic).toEqual(TWIN);
  });

  it('degrades to the twin on HTTP error and logs a degraded comparison', async () => {
    process.env.TYPESAFE_API_KEY = 'test-key';
    const { fetchFn, calls } = captureFetch(httpErrorResponse);
    const result = await call({ point: 'model-routing', fetchFn });
    expect(result).toEqual({ answer: TWIN, source: 'twin', mode: 'degraded' });
    expect(calls).toHaveLength(1);
    const line = JSON.parse(await readLog());
    expect(line.mode).toBe('degraded');
    expect(line.jev).toBeNull();
  });

  it('logs every answer by name and takes jev/confidence from the first question asked', async () => {
    process.env.TYPESAFE_API_KEY = 'test-key';
    process.env.OMC_JEV = 'model-routing:active';
    const answers = {
      effort: { type: 'score', score: 2.1, confidence: 0.6 },
      'model-tier': { type: 'choice', choice: 'opus', confidence: 0.9 },
    };
    const { fetchFn } = captureFetch(() => ({ ok: true, status: 200, json: async () => ({ answers }) }) as unknown as Response);
    const result = await resolveJudgment({
      point: 'model-routing',
      state: { prompt: 'hi' },
      questions: {
        'model-tier': QUESTIONS.route,
        effort: { type: 'score', criteria: { low: 'low', high: 'high' } },
      },
      twin: () => TWIN,
      fetchFn,
    });
    expect(result.answer).toEqual(answers['model-tier']);
    const line = JSON.parse(await readLog());
    expect(line.jev).toEqual(answers['model-tier']);
    expect(line.confidence).toBe(0.9);
    expect(line.answers).toEqual(answers);
  });

  it('logs answers as null on a degraded comparison', async () => {
    process.env.TYPESAFE_API_KEY = 'test-key';
    const { fetchFn } = captureFetch(httpErrorResponse);
    await call({ point: 'model-routing', fetchFn });
    const line = JSON.parse(await readLog());
    expect(line.mode).toBe('degraded');
    expect(line.answers).toBeNull();
  });

  it('degrades to the twin on an invalid Jev response', async () => {
    process.env.TYPESAFE_API_KEY = 'test-key';
    const { fetchFn } = captureFetch(() => ({ ok: true, status: 200, json: async () => ({}) }) as unknown as Response);
    const result = await call({ point: 'model-routing', fetchFn });
    expect(result.mode).toBe('degraded');
  });

  it('OMC_JEV_MAX_REQUESTS caps requests for the process', async () => {
    process.env.TYPESAFE_API_KEY = 'test-key';
    process.env.OMC_JEV_MAX_REQUESTS = '1';
    const { fetchFn, calls } = captureFetch(() => jevOk({ choice: 'x' }));
    const first = await call({ point: 'model-routing', fetchFn });
    expect(first.mode).toBe('shadow');
    const second = await call({ point: 'model-routing', fetchFn });
    expect(second).toEqual({ answer: TWIN, source: 'twin', mode: 'cap' });
    expect(calls).toHaveLength(1);
    const log = await readLog();
    expect(log.split('\n').filter(Boolean)).toHaveLength(1);
  });

  it('opens the circuit after 3 consecutive failures for the rest of the process', async () => {
    process.env.TYPESAFE_API_KEY = 'test-key';
    const { fetchFn, calls } = captureFetch(httpErrorResponse);
    for (let i = 0; i < 3; i++) {
      const result = await call({ point: 'model-routing', fetchFn });
      expect(result.mode).toBe('degraded');
    }
    const fourth = await call({ point: 'model-routing', fetchFn });
    expect(fourth.mode).toBe('circuit-open');
    expect(calls).toHaveLength(3);
  });

  it('a success resets the failure streak before the breaker opens', async () => {
    process.env.TYPESAFE_API_KEY = 'test-key';
    let failing = true;
    const { fetchFn, calls } = captureFetch(() => (failing ? httpErrorResponse() : jevOk({ choice: 'x' })));
    for (let i = 0; i < 2; i++) {
      await call({ point: 'model-routing', fetchFn });
    }
    failing = false;
    const ok = await call({ point: 'model-routing', fetchFn });
    expect(ok.mode).toBe('shadow');
    failing = true;
    const next = await call({ point: 'model-routing', fetchFn });
    expect(next.mode).toBe('degraded');
    expect(calls).toHaveLength(4);
  });

  it('bounds state excerpts to OMC_JEV_EXCERPT_CHARS before sending and logging', async () => {
    process.env.TYPESAFE_API_KEY = 'test-key';
    process.env.OMC_JEV_EXCERPT_CHARS = '50';
    const long = 'a'.repeat(500);
    const { fetchFn, calls } = captureFetch(() => jevOk({ choice: 'x' }));
    await call({ point: 'context-pruning', state: { prompt: long, nested: { deep: long }, list: [long] }, fetchFn });
    const body = JSON.parse(calls[0].init?.body as string);
    expect(body.state.prompt).toHaveLength(50);
    expect(body.state.nested.deep).toHaveLength(50);
    expect(body.state.list[0]).toHaveLength(50);
    const line = JSON.parse(await readLog());
    expect(line.state.prompt).toHaveLength(50);
    expect(line.state.nested.deep).toHaveLength(50);
  });

  it('bounds loop-continuation state to 2000 characters by default, whatever OMC_JEV_EXCERPT_CHARS is', async () => {
    process.env.TYPESAFE_API_KEY = 'test-key';
    process.env.OMC_JEV_EXCERPT_CHARS = '50';
    const state = { last_assistant_message: 'a'.repeat(2500), continuation_excerpt: 'b'.repeat(2500) };
    const { fetchFn, calls } = captureFetch(() => jevOk({ choice: 'x' }));
    await call({ point: 'loop-continuation', state, fetchFn });
    process.env.OMC_JEV_EXCERPT_CHARS_LOOP_CONTINUATION = '200';
    await call({ point: 'loop-continuation', state, fetchFn });
    const [byDefault, lowered] = calls.map((entry) => JSON.parse(entry.init?.body as string));
    expect(byDefault.state.last_assistant_message).toHaveLength(2000);
    expect(byDefault.state.continuation_excerpt).toHaveLength(2000);
    expect(lowered.state.last_assistant_message).toHaveLength(200);
    expect(lowered.state.continuation_excerpt).toHaveLength(200);
  });

  it.each([
    ['task-size', 4000, 'OMC_JEV_EXCERPT_CHARS_TASK_SIZE'],
    ['skill-trigger', 1000, 'OMC_JEV_EXCERPT_CHARS_SKILL_TRIGGER'],
    ['learner-extraction', 2000, 'OMC_JEV_EXCERPT_CHARS_LEARNER_EXTRACTION'],
  ])('bounds %s state to %i characters by default, whatever OMC_JEV_EXCERPT_CHARS is, and %s changes it', async (point, limit, variable) => {
    process.env.TYPESAFE_API_KEY = 'test-key';
    process.env.OMC_JEV = point;
    process.env.OMC_JEV_EXCERPT_CHARS = '50';
    const state = { prompt: 'a'.repeat(limit + 500) };
    const { fetchFn, calls } = captureFetch(() => jevOk({ choice: 'x' }));
    await call({ point, state, fetchFn });
    process.env[variable] = '300';
    await call({ point, state, fetchFn });
    const [byDefault, lowered] = calls.map((entry) => JSON.parse(entry.init?.body as string));
    expect(byDefault.state.prompt).toHaveLength(limit);
    expect(lowered.state.prompt).toHaveLength(300);
  });

  it('sends question definitions whole, whatever OMC_JEV_EXCERPT_CHARS is', async () => {
    process.env.TYPESAFE_API_KEY = 'test-key';
    process.env.OMC_JEV_EXCERPT_CHARS = '50';
    const questions = {
      route: { type: 'choice' as const, instructions: 'i'.repeat(300), criteria: { haiku: 'h'.repeat(300), opus: 'o'.repeat(300) } },
    };
    const { fetchFn, calls } = captureFetch(() => jevOk({ choice: 'haiku' }));
    await resolveJudgment({
      point: 'context-pruning',
      state: { prompt: 'a'.repeat(500) },
      questions,
      twin: () => 'haiku',
      fetchFn,
    });
    const body = JSON.parse(calls[0].init?.body as string);
    expect(body.state.prompt).toHaveLength(50);
    expect(body.questions.route.instructions).toHaveLength(300);
    expect(body.questions.route.criteria.opus).toHaveLength(300);
  });

  it('propagates twin errors instead of masking them', async () => {
    process.env.TYPESAFE_API_KEY = 'test-key';
    const { fetchFn } = captureFetch(() => jevOk({ choice: 'opus' }));
    await expect(
      resolveJudgment({
        point: 'model-routing',
        state: {},
        questions: QUESTIONS,
        twin: () => { throw new Error('twin bug'); },
        fetchFn,
      }),
    ).rejects.toThrow('twin bug');
  });

  it('non-blocking shadow returns the twin immediately and logs when Jev settles', async () => {
    process.env.TYPESAFE_API_KEY = 'test-key';
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fetchFn = (async () => {
      await gate;
      return jevOk({ choice: 'opus' });
    }) as unknown as typeof fetch;
    const pending = call({ point: 'model-routing', blocking: false, fetchFn });
    const result = await pending;
    expect(result).toEqual({ answer: TWIN, source: 'twin', mode: 'shadow' });
    release?.();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const line = JSON.parse(await readLog());
    expect(line.mode).toBe('shadow');
    expect(line.jev).toEqual({ type: 'choice', choice: 'opus' });
  });

  it('OMC_JEV=all opts every point into shadow', async () => {
    process.env.TYPESAFE_API_KEY = 'test-key';
    process.env.OMC_JEV = 'all';
    const { fetchFn, calls } = captureFetch(() => jevOk({ choice: 'x' }));
    const a = await call({ point: 'model-routing', fetchFn });
    const b = await call({ point: 'task-size', fetchFn });
    expect(a.mode).toBe('shadow');
    expect(b.mode).toBe('shadow');
    expect(calls).toHaveLength(2);
  });

  it('OMC_JEV=all:active makes Jev decide at every point (source jev, log mode active)', async () => {
    process.env.TYPESAFE_API_KEY = 'test-key';
    process.env.OMC_JEV = 'all:active';
    const { fetchFn, calls } = captureFetch(() => jevOk({ choice: 'opus', confidence: 0.9 }));
    const result = await call({
      point: 'model-routing',
      fetchFn,
      mapAnswer: (a) => ({ tier: a.choice ?? '' }),
    });
    expect(result).toEqual({ answer: { tier: 'opus' }, source: 'jev', mode: 'active' });
    expect(calls).toHaveLength(1);
    const line = JSON.parse(await readLog());
    expect(line.mode).toBe('active');
  });

  it('OMC_JEV=point:active activates that point only; other opted-in point stays shadow', async () => {
    process.env.TYPESAFE_API_KEY = 'test-key';
    process.env.OMC_JEV = 'model-routing:active,skill-trigger';
    const { fetchFn } = captureFetch(() => jevOk({ choice: 'opus' }));
    const active = await call({ point: 'model-routing', fetchFn, mapAnswer: (a) => ({ tier: a.choice ?? '' }) });
    const shadow = await call({ point: 'skill-trigger', fetchFn });
    expect(active).toEqual({ answer: { tier: 'opus' }, source: 'jev', mode: 'active' });
    expect(shadow.mode).toBe('shadow');
  });

  it('degrade path intact under env activation: active-by-env + failing transport returns twin', async () => {
    process.env.TYPESAFE_API_KEY = 'test-key';
    process.env.OMC_JEV = 'model-routing:active';
    const { fetchFn } = captureFetch(httpErrorResponse);
    const result = await call({ point: 'model-routing', fetchFn });
    expect(result).toEqual({ answer: TWIN, source: 'twin', mode: 'degraded' });
    const line = JSON.parse(await readLog());
    expect(line.mode).toBe('degraded');
  });

  it('warns once per point when env activation makes Jev decide', async () => {
    process.env.TYPESAFE_API_KEY = 'test-key';
    process.env.OMC_JEV = 'model-routing:active';
    const { fetchFn } = captureFetch(() => jevOk({ choice: 'opus' }));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await call({ point: 'model-routing', fetchFn });
      await call({ point: 'model-routing', fetchFn });
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy.mock.calls[0][0]).toContain('ACTIVE via env');
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('records Jev token usage in the shadow log when the response carries it', async () => {
    process.env.TYPESAFE_API_KEY = 'test-key';
    const { fetchFn } = captureFetch(() => ({
      ok: true,
      status: 200,
      json: async () => ({ answers: { route: { type: 'choice', choice: 'opus' } }, usage: { input_tokens: 120, output_tokens: 30 } }),
    }) as unknown as Response);
    await call({ point: 'model-routing', fetchFn });
    const line = JSON.parse(await readLog());
    expect(line.usage).toEqual({ input_tokens: 120, output_tokens: 30 });
  });

  it('drops malformed Jev usage instead of logging it verbatim', async () => {
    process.env.TYPESAFE_API_KEY = 'test-key';
    const { fetchFn } = captureFetch(() => ({
      ok: true,
      status: 200,
      json: async () => ({ answers: { route: { type: 'choice', choice: 'opus' } }, usage: { input_tokens: '120', output_tokens: 30, extra: 'x'.repeat(10_000) } }),
    }) as unknown as Response);
    await call({ point: 'model-routing', fetchFn });
    const line = JSON.parse(await readLog());
    expect(line).not.toHaveProperty('usage');
  });

  it('OMC_JEV_QUIET=1 silences the env-activation warning', async () => {
    process.env.TYPESAFE_API_KEY = 'test-key';
    process.env.OMC_JEV = 'model-routing:active';
    process.env.OMC_JEV_QUIET = '1';
    const { fetchFn } = captureFetch(() => jevOk({ choice: 'opus' }));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await call({ point: 'model-routing', fetchFn });
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe('the requested model (OMC_JEV_MODEL)', () => {
  const bodyModel = async () => {
    const { fetchFn, calls } = captureFetch(() => jevOk({ choice: 'opus' }));
    await call({ point: 'model-routing', fetchFn });
    return JSON.parse(calls[0].init?.body as string).model;
  };

  it('a set variable names the model in the request body, surrounding spaces trimmed', async () => {
    process.env.TYPESAFE_API_KEY = 'test-key';
    process.env.OMC_JEV_MODEL = 'jev-2026.2';
    expect(await bodyModel()).toBe('jev-2026.2');
    process.env.OMC_JEV_MODEL = '  jev-2026.3  ';
    expect(await bodyModel()).toBe('jev-2026.3');
  });

  it('an unset or blank variable asks for the default alias', async () => {
    process.env.TYPESAFE_API_KEY = 'test-key';
    expect(await bodyModel()).toBe('jev-latest');
    process.env.OMC_JEV_MODEL = '   ';
    expect(await bodyModel()).toBe('jev-latest');
    process.env.OMC_JEV_MODEL = '';
    expect(await bodyModel()).toBe('jev-latest');
  });
});

describe('a private path in the served model', () => {
  it('is hidden in the shadow line', async () => {
    process.env.TYPESAFE_API_KEY = 'test-key';
    process.env.OMC_JEV_COMPACT_PRIVATE_PATHS = '/data/clients';
    const { fetchFn } = captureFetch(() => ({ ok: true, status: 200, json: async () => ({ answers: { route: { type: 'choice', choice: 'opus' } }, model: 'jev-2026.1 (/data/clients/x)' }) }) as unknown as Response);
    await call({ point: 'model-routing', fetchFn });
    expect(JSON.parse(await readLog()).model).toBe('jev-2026.1 ([private path])');
  });
});

describe('a key fragment in the served model', () => {
  const KEY = 'tsk-test-SECRET-KEY-8f3a2c91';

  it('is withheld in the shadow line, and the line holds no fragment of the key, where the 100-character cut would split the key run', async () => {
    process.env.TYPESAFE_API_KEY = KEY;
    // 95 characters that hold no part of the key, then 12 of it: the cut would keep 5 of them, so the raw name is checked first.
    const model = 'm'.repeat(95) + KEY.slice(0, 12);
    const { fetchFn } = captureFetch(() => ({ ok: true, status: 200, json: async () => ({ answers: { route: { type: 'choice', choice: 'opus' } }, model }) }) as unknown as Response);
    await call({ point: 'model-routing', fetchFn });
    const logged = await readLog();
    expect(JSON.parse(logged).model).toBe('[withheld]');
    expect(logged).not.toContain(KEY.slice(0, 5));
  });
});
