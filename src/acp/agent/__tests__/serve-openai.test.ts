import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Scheduler, type ServeHandle, startServe } from '../http.js';
import {
  assistantText,
  makeQuery,
  type Message,
  type QueryControl,
  queryControls,
  type Responder,
  resultMessage,
  waitFor,
} from './helpers/agent-harness.js';

vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>()),
  query: vi.fn(),
}));

const TOKEN = 'tk-test';
const ENV = { OMC_ACP_AGENT: '1', OMC_SERVE_TOKEN: TOKEN };
const AUTH = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };

/** Every prompt the agent received, in order. */
let prompts: string[] = [];
let release!: () => void;
let gate!: Promise<void>;

/**
 * "hold" waits until the test releases it, "slow" runs until interrupted, "ask" and "ask-secret" ask
 * for a permission, "read" asks for a read-only tool, "tool" uses a tool, anything else answers "Hello".
 */
const respond: Responder = async function* (text: string, control: QueryControl) {
  prompts.push(text);
  if (text === 'hold') {
    yield assistantText('s', 'start');
    await gate;
    yield assistantText('s', 'end');
    yield resultMessage('s');
    return;
  }
  if (text === 'slow') {
    yield assistantText('s', 'working');
    await control.interrupted;
    yield resultMessage('s', 'error_during_execution');
    return;
  }
  if (text === 'ask') {
    const verdict = await control.canUseTool('Bash', { command: 'ls' }, 'tu1');
    yield assistantText('s', String(verdict.behavior));
    yield resultMessage('s');
    return;
  }
  if (text === 'ask-secret') {
    const verdict = await control.canUseTool('Bash', { command: 'curl sk-ant-api03-abcdefghijklmnopqrstuvwxyz' }, 'tu2');
    yield assistantText('s', String(verdict.behavior));
    yield resultMessage('s');
    return;
  }
  if (text === 'read') {
    const verdict = await control.canUseTool('Read', { file_path: 'a.txt' }, 'tu3');
    yield assistantText('s', String(verdict.behavior));
    yield resultMessage('s');
    return;
  }
  if (text === 'tool') {
    yield { type: 'assistant', session_id: 's', message: { content: [{ type: 'tool_use', id: 'tu4', name: 'Read', input: { file_path: 'a.txt' } }] } };
    yield assistantText('s', 'done');
    yield resultMessage('s');
    return;
  }
  yield assistantText('s', 'Hello');
  yield resultMessage('s');
};

/** Timers the test fires by hand: `advance` moves the clock and runs the callbacks that came due. */
class FakeScheduler implements Scheduler {
  private now = 0;
  private nextId = 1;
  private readonly timers = new Map<number, { due: number; every?: number; run: () => void }>();

  setInterval(run: () => void, ms: number): unknown {
    return this.add(run, ms, ms);
  }

  setTimeout(run: () => void, ms: number): unknown {
    return this.add(run, ms);
  }

  clearInterval(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  /** Intervals still scheduled. */
  get intervals(): number {
    return [...this.timers.values()].filter((timer) => timer.every !== undefined).length;
  }

  advance(ms: number): void {
    const target = this.now + ms;
    for (;;) {
      const due = [...this.timers.entries()]
        .filter(([, timer]) => timer.due <= target)
        .sort(([, a], [, b]) => a.due - b.due)[0];
      if (due === undefined) break;
      const [id, timer] = due;
      this.now = timer.due;
      if (timer.every === undefined) this.timers.delete(id);
      else timer.due += timer.every;
      timer.run();
    }
    this.now = target;
  }

  private add(run: () => void, ms: number, every?: number): number {
    const id = this.nextId++;
    this.timers.set(id, { due: this.now + ms, every, run });
    return id;
  }
}

let server: ServeHandle;
let base: string;
let scheduler: FakeScheduler;

beforeEach(async () => {
  queryControls.length = 0;
  prompts = [];
  gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.mocked(query).mockImplementation(((params: Parameters<typeof query>[0]) =>
    makeQuery(params as never, respond)) as typeof query);
  scheduler = new FakeScheduler();
  server = await startServe({ port: 0, env: ENV, cwd: mkdtempSync(join(tmpdir(), 'omc-serve-openai-')), scheduler });
  base = `http://127.0.0.1:${server.port}`;
});

afterEach(async () => {
  release();
  await server.close();
});

async function post(path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${base}${path}`, { method: 'POST', headers: { ...AUTH, ...headers }, body: JSON.stringify(body) });
}

async function postJson(path: string, body: unknown, headers: Record<string, string> = {}): Promise<Message> {
  const response = await post(path, body, headers);
  expect(response.status).toBe(200);
  return (await response.json()) as Message;
}

/** Reads the run's SSE stream until `until` matches the text received so far. */
async function readEvents(runId: string, until: (text: string) => boolean): Promise<string> {
  const response = await fetch(`${base}/v1/runs/${runId}/events`, { headers: AUTH });
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';
  while (!until(text)) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  await reader.cancel();
  return text;
}

async function startRun(prompt: string): Promise<string> {
  const response = await post('/v1/runs', { prompt });
  expect(response.status).toBe(202);
  return ((await response.json()) as Message).run_id as string;
}

describe('omc serve: health and models', () => {
  it('GET /health answers 200 without a token', async () => {
    const response = await fetch(`${base}/health`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok' });
  });

  it('GET /v1/models needs the token and lists the omc model', async () => {
    expect((await fetch(`${base}/v1/models`)).status).toBe(401);

    const response = await fetch(`${base}/v1/models`, { headers: AUTH });
    expect(response.status).toBe(200);
    const body = (await response.json()) as Message;
    expect(body.data[0].id).toBe('omc');
  });
});

describe('omc serve: chat completions', () => {
  it('folds the whole conversation into one prompt for a new session', async () => {
    const body = await postJson('/v1/chat/completions', {
      messages: [
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'second' },
      ],
    });

    expect(body.object).toBe('chat.completion');
    expect(body.choices[0].message.content).toBe('Hello');
    expect(prompts).toEqual(['user: first\n\nassistant: ok\n\nuser: second']);
  });

  it('refuses a conversation whose last message is not from the user', async () => {
    const response = await post('/v1/chat/completions', {
      messages: [
        { role: 'user', content: 'a' },
        { role: 'assistant', content: 'b' },
      ],
    });
    expect(response.status).toBe(400);
  });

  it('runs read-only tools and denies the others', async () => {
    const read = await postJson('/v1/chat/completions', { messages: [{ role: 'user', content: 'read' }] });
    expect(read.choices[0].message.content).toBe('allow');

    const bash = await postJson('/v1/chat/completions', { messages: [{ role: 'user', content: 'ask' }] });
    expect(bash.choices[0].message.content).toBe('deny');
  });

  it('streams chunks, a tool progress event and ends with [DONE]', async () => {
    const response = await post('/v1/chat/completions', { messages: [{ role: 'user', content: 'tool' }], stream: true });
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const text = await response.text();

    expect(text).toContain('"object":"chat.completion.chunk"');
    expect(text).toContain('event: omc.tool.progress');
    expect(text).toContain('"name":"Read"');
    expect(text).toContain('"content":"done"');
    expect(text.endsWith('data: [DONE]\n\n')).toBe(true);
  });

  it('sends no tool progress when tool_progress_events is false', async () => {
    const response = await post('/v1/chat/completions', {
      messages: [{ role: 'user', content: 'tool' }],
      stream: true,
      tool_progress_events: false,
    });
    const text = await response.text();

    expect(text).not.toContain('omc.tool.progress');
    expect(text).toContain('data: [DONE]');
  });

  it('sends a keep-alive comment every 10 seconds while the stream is open', async () => {
    const response = await post('/v1/chat/completions', { messages: [{ role: 'user', content: 'hold' }], stream: true });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (!text.includes('start')) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    expect(scheduler.intervals).toBe(1);

    scheduler.advance(10_000);
    release();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }

    expect(text).toContain(': keep-alive');
    expect(text).toContain('end');
    expect(text.endsWith('data: [DONE]\n\n')).toBe(true);
    expect(scheduler.intervals).toBe(0);
  });
});

describe('omc serve: sessions and idempotency', () => {
  it('X-OMC-Session-Id continues one session and sends only the new message', async () => {
    await postJson('/v1/chat/completions', { messages: [{ role: 'user', content: 'hi' }] }, { 'X-OMC-Session-Id': 's1' });
    await postJson('/v1/chat/completions', { messages: [{ role: 'user', content: 'again' }] }, { 'X-OMC-Session-Id': 's1' });

    expect(queryControls).toHaveLength(1);
    expect(prompts).toEqual(['hi', 'again']);
  });

  it('Idempotency-Key replays the stored answer without a new run', async () => {
    const headers = { 'Idempotency-Key': 'k1' };
    const first = await postJson('/v1/chat/completions', { messages: [{ role: 'user', content: 'hi' }] }, headers);
    const second = await postJson('/v1/chat/completions', { messages: [{ role: 'user', content: 'hi' }] }, headers);

    expect(second).toEqual(first);
    expect(queryControls).toHaveLength(1);
    expect(prompts).toHaveLength(1);
  });
});

describe('omc serve: responses', () => {
  it('POST /v1/responses answers with output_text', async () => {
    const body = await postJson('/v1/responses', { model: 'omc', input: 'hi' });

    expect(body.object).toBe('response');
    expect(body.status).toBe('completed');
    expect(body.output_text).toBe('Hello');
    expect(String(body.id)).toMatch(/^resp_/);
  });

  it('previous_response_id continues the session with the new input', async () => {
    const first = await postJson('/v1/responses', { input: 'hi' });
    const second = await postJson('/v1/responses', { input: 'again', previous_response_id: first.id });

    expect(second.id).not.toBe(first.id);
    expect(queryControls).toHaveLength(1);
    expect(prompts).toEqual(['hi', 'again']);
  });

  it('an unknown previous_response_id answers 404', async () => {
    const response = await post('/v1/responses', { input: 'hi', previous_response_id: 'resp_missing' });
    expect(response.status).toBe(404);
  });

  it('refuses stream on /v1/responses', async () => {
    const response = await post('/v1/responses', { input: 'hi', stream: true });
    expect(response.status).toBe(400);
  });
});

describe('omc serve: approvals', () => {
  it('approval.requested carries a redacted preview, not the token', async () => {
    const runId = await startRun('ask-secret');
    const requested = await readEvents(runId, (text) => text.includes('event: approval.requested'));

    expect(requested).toContain('"preview"');
    expect(requested).not.toContain('abcdefghijklmnopqrstuvwxyz');
  });

  it('no decision before the timeout denies the tool', async () => {
    const runId = await startRun('ask');
    await readEvents(runId, (text) => text.includes('event: approval.requested'));

    scheduler.advance(300_000);
    const events = await readEvents(runId, (text) => text.includes('event: run.completed'));
    expect(events).toContain('"text":"deny"');
  });

  it('a second decision on the same approval answers 409', async () => {
    const runId = await startRun('ask');
    const requested = await readEvents(runId, (text) => text.includes('event: approval.requested'));
    const approvalId = /"approval_id":"([^"]+)"/.exec(requested)?.[1];

    const first = await post(`/v1/runs/${runId}/approval`, { approval_id: approvalId, decision: 'allow' });
    expect(first.status).toBe(200);
    const second = await post(`/v1/runs/${runId}/approval`, { approval_id: approvalId, decision: 'allow' });
    expect(second.status).toBe(409);
  });
});

describe('omc serve: capabilities and jobs', () => {
  it('capabilities lists the new endpoints', async () => {
    const response = await fetch(`${base}/v1/capabilities`, { headers: AUTH });
    const body = (await response.json()) as Message;

    expect(body.endpoints).toEqual(
      expect.arrayContaining(['GET /health', 'GET /v1/models', 'POST /v1/responses', 'POST /api/jobs', 'GET /api/jobs']),
    );
  });

  it('a job runs its prompt on each interval of the injected clock', async () => {
    const created = await post('/api/jobs', { interval_seconds: 120, prompt: 'x' });
    expect(created.status).toBe(201);
    expect(queryControls).toHaveLength(0);

    scheduler.advance(120_000);
    await waitFor(() => (queryControls.length === 1 ? true : undefined), 'first job run');
    expect(queryControls).toHaveLength(1);
    scheduler.advance(120_000);
    await waitFor(() => (queryControls.length === 2 ? true : undefined), 'second job run');
    expect(queryControls).toHaveLength(2);
  });

  it('a job that cannot start is kept and reports last_error', async () => {
    vi.mocked(query).mockImplementationOnce(() => {
      throw new Error('boom');
    });
    await post('/api/jobs', { interval_seconds: 60, prompt: 'x' });

    scheduler.advance(60_000);
    const listed = await fetch(`${base}/api/jobs`, { headers: AUTH });
    const body = (await listed.json()) as Message;
    expect(body.jobs[0]).toMatchObject({ interval_seconds: 60, last_error: 'boom' });
  });

  it('refuses an interval that is not a whole number of seconds', async () => {
    const response = await post('/api/jobs', { interval_seconds: 0, prompt: 'x' });
    expect(response.status).toBe(400);
  });
});
