import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ServeHandle, startServe } from '../http.js';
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

/** Every user text the agent received, in order. */
const texts: string[] = [];

/** "hold" waits until the test calls openGate() or the turn is interrupted. */
let openGate!: () => void;
let gate!: Promise<void>;

/** "slow" runs until interrupted, "hold" until the gate opens, "ask" asks for a permission, anything else answers "Hello". */
const respond: Responder = async function* (text: string, control: QueryControl) {
  texts.push(text);
  if (text === 'crash') throw new Error('sdk crash');
  if (text === 'hold') {
    yield assistantText('s', 'working');
    await Promise.race([gate, control.interrupted]);
    yield assistantText('s', 'first');
    yield resultMessage('s');
    return;
  }
  // "slow-gated" is interrupted, then waits for the gate: the turn in progress is still running while a stop is pending.
  if (text === 'slow-gated') {
    yield assistantText('s', 'working');
    await control.interrupted;
    await gate;
    yield resultMessage('s', 'error_during_execution');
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
  yield assistantText('s', 'Hello');
  yield resultMessage('s');
};

let server: ServeHandle;
let base: string;

beforeEach(async () => {
  queryControls.length = 0;
  texts.length = 0;
  gate = new Promise<void>((resolve) => {
    openGate = resolve;
  });
  vi.mocked(query).mockImplementation(((params: Parameters<typeof query>[0]) =>
    makeQuery(params as never, respond)) as typeof query);
  server = await startServe({ port: 0, env: ENV, cwd: mkdtempSync(join(tmpdir(), 'omc-serve-')) });
  base = `http://127.0.0.1:${server.port}`;
});

afterEach(async () => {
  await server.close();
});

async function post(path: string, body: unknown): Promise<Response> {
  return fetch(`${base}${path}`, { method: 'POST', headers: AUTH, body: JSON.stringify(body) });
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

async function startRun(prompt: string, session?: string): Promise<string> {
  const response = await post('/v1/runs', { prompt, session });
  expect(response.status).toBe(202);
  const body = (await response.json()) as Message;
  return body.run_id as string;
}

describe('omc serve (06.6)', () => {
  it('answers 401 without the bearer token', async () => {
    const anonymous = await fetch(`${base}/v1/capabilities`);
    expect(anonymous.status).toBe(401);

    const wrong = await fetch(`${base}/v1/capabilities`, { headers: { Authorization: 'Bearer nope' } });
    expect(wrong.status).toBe(401);

    const allowed = await fetch(`${base}/v1/capabilities`, { headers: AUTH });
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toMatchObject({ kind: 'serve' });
  });

  it('answers 401 to every /v1 route without a valid token, and listens on 127.0.0.1 only', async () => {
    const routes: Array<[string, string]> = [
      ['GET', '/v1/capabilities'],
      ['POST', '/v1/runs'],
      ['GET', '/v1/runs/r1/events'],
      ['POST', '/v1/runs/r1/steer'],
      ['POST', '/v1/runs/r1/stop'],
      ['POST', '/v1/chat/completions'],
    ];
    for (const [method, path] of routes) {
      const body = method === 'GET' ? undefined : '{}';
      const anonymous = await fetch(`${base}${path}`, { method, body });
      expect(anonymous.status, `${method} ${path} without a token`).toBe(401);
      const wrong = await fetch(`${base}${path}`, { method, headers: { Authorization: 'Bearer nope' }, body });
      expect(wrong.status, `${method} ${path} with a wrong token`).toBe(401);
    }
    expect(server.host).toBe('127.0.0.1');
  });

  it('a run answers 202 and its SSE stream carries the delta and run.completed', async () => {
    const runId = await startRun('Hello');
    const events = await readEvents(runId, (text) => text.includes('event: run.completed'));

    expect(events).toContain('event: message.delta');
    expect(events).toContain('"text":"Hello"');
    expect(events).toContain('event: run.completed');
  });

  it('POST /stop on a running run ends it with run.cancelled', async () => {
    const runId = await startRun('slow');
    await readEvents(runId, (text) => text.includes('working'));

    const stopped = await post(`/v1/runs/${runId}/stop`, {});
    expect(stopped.status).toBe(200);

    const events = await readEvents(runId, (text) => text.includes('event: run.cancelled'));
    expect(events).toContain('event: run.cancelled');
    expect(queryControls[0].interruptCalls).toBe(1);
  });

  it('POST /steer after the run finished answers 409 run_not_accepting_steer', async () => {
    const runId = await startRun('Hello');
    await readEvents(runId, (text) => text.includes('event: run.completed'));

    const steered = await post(`/v1/runs/${runId}/steer`, { text: 'more' });
    expect(steered.status).toBe(409);
    expect(await steered.json()).toMatchObject({ error: { code: 'run_not_accepting_steer' } });
  });

  it('POST /v1/runs/:id/approval is no longer a route', async () => {
    const runId = await startRun('Hello');
    const response = await post(`/v1/runs/${runId}/approval`, { approval_id: 'a1', decision: 'allow' });
    expect(response.status).toBe(404);
  });

  it('a run whose tool needs a decision gets a denial, with no approval to wait for', async () => {
    const runId = await startRun('ask');
    const events = await readEvents(runId, (text) => text.includes('event: run.completed'));
    expect(events).toContain('"text":"deny"');
    expect(events).toContain('event: run.completed');
  });

  it('POST /v1/chat/completions sends the system text and the earlier turns with the last user message', async () => {
    const response = await post('/v1/chat/completions', {
      messages: [
        { role: 'system', content: 'Answer briefly.' },
        { role: 'user', content: 'pytanie A' },
        { role: 'assistant', content: 'odpowiedz A' },
        { role: 'user', content: [{ type: 'text', text: 'pytanie B' }] },
      ],
    });
    expect(response.status).toBe(200);
    expect(texts).toEqual(['Answer briefly.\n\nEarlier conversation:\nUser: pytanie A\nAssistant: odpowiedz A\n\npytanie B']);
  });

  it('POST /v1/chat/completions refuses a message part that is not text with 400', async () => {
    const response = await post('/v1/chat/completions', {
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.test/a.png' } }] }],
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'unsupported_content' } });
    expect(texts).toEqual([]);
  });

  it('POST /v1/chat/completions returns the reply as choices[0].message.content', async () => {
    const response = await post('/v1/chat/completions', { messages: [{ role: 'user', content: 'Hello' }] });
    expect(response.status).toBe(200);
    const body = (await response.json()) as Message;
    expect(body.choices[0].message.content).toBe('Hello');
  });

  it('POST /v1/chat/completions denies a Bash tool_use without asking', async () => {
    const response = await post('/v1/chat/completions', { messages: [{ role: 'user', content: 'ask' }] });
    expect(response.status).toBe(200);
    const body = (await response.json()) as Message;
    expect(body.choices[0].message.content).toBe('deny');
    const control = queryControls[queryControls.length - 1];
    expect(control.options.allowedTools).not.toContain('Bash');
    expect(control.options.permissionMode).toBe('default');
  });

  it('a stream whose turn fails ends with an error frame before [DONE]', async () => {
    const response = await post('/v1/chat/completions', { stream: true, messages: [{ role: 'user', content: 'crash' }] });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain('"error"');
    expect(text).toContain('sdk crash');
    expect(text.trimEnd().endsWith('data: [DONE]')).toBe(true);
  });

  it('POST /v1/chat/completions sends developer text ahead of the user message, and answers 400 for an unknown role', async () => {
    const response = await post('/v1/chat/completions', {
      messages: [
        { role: 'developer', content: 'Answer in one word.' },
        { role: 'user', content: 'Hello' },
      ],
    });
    expect(response.status).toBe(200);
    expect(texts[texts.length - 1]).toBe('Answer in one word.\n\nHello');

    const unknown = await post('/v1/chat/completions', { messages: [{ role: 'tool', content: 'x' }, { role: 'user', content: 'Hello' }] });
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toMatchObject({ error: { code: 'unsupported_role' } });
  });

  it('a client that disconnects from a streamed chat stops its turn', async () => {
    const controller = new AbortController();
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: 'slow' }] }),
      signal: controller.signal,
    });
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain('working');
    controller.abort();
    await waitFor(() => (queryControls[queryControls.length - 1].interruptCalls === 1 ? true : undefined), 'interrupt after disconnect');
  });

  it('POST /steer on a running run answers 200, and the steered text reaches the SDK after the turn', async () => {
    const seen: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(query).mockImplementationOnce(((params: Parameters<typeof query>[0]) =>
      makeQuery(params as never, async function* (text: string) {
        seen.push(text);
        if (text === 'first') {
          yield assistantText('s', 'working');
          await gate;
        }
        yield assistantText('s', `answer to ${text}`);
        yield resultMessage('s');
      })) as typeof query);
    const runId = await startRun('first');
    await readEvents(runId, (text) => text.includes('working'));

    const steered = await post(`/v1/runs/${runId}/steer`, { text: 'more' });
    expect(steered.status).toBe(200);
    expect(await steered.json()).toMatchObject({ status: 'accepted' });

    release();
    const events = await readEvents(runId, (text) => text.includes('event: run.completed'));
    expect(seen).toEqual(['first', 'more']);
    expect(events).toContain('"text":"answer to more"');
  });

  it('a steer the run ends before sending is reported as steer.dropped before run.cancelled', async () => {
    const runId = await startRun('slow');
    await readEvents(runId, (text) => text.includes('working'));

    const steered = await post(`/v1/runs/${runId}/steer`, { text: 'more' });
    expect(steered.status).toBe(200);
    await post(`/v1/runs/${runId}/stop`, {});

    const events = await readEvents(runId, (text) => text.includes('event: run.cancelled'));
    expect(events).toContain('event: steer.dropped\ndata: {"text":"more"}\n\n');
    expect(events.indexOf('event: steer.dropped')).toBeLessThan(events.indexOf('event: run.cancelled'));
  });

  it('closing the server interrupts a turn that is still running', async () => {
    const local = await startServe({ port: 0, env: ENV, cwd: mkdtempSync(join(tmpdir(), 'omc-serve-')) });
    const response = await fetch(`http://127.0.0.1:${local.port}/v1/runs`, { method: 'POST', headers: AUTH, body: JSON.stringify({ prompt: 'slow' }) });
    expect(response.status).toBe(202);
    await waitFor(() => (queryControls.length === 1 ? true : undefined), 'the run query');

    await local.close();
    expect(queryControls[0].interruptCalls).toBe(1);
  });

  it('a named session keeps its conversation while a run is open, and a second run gets 409 session_busy', async () => {
    const slow = await startRun('slow', 'ci');
    await readEvents(slow, (text) => text.includes('working'));

    const busy = await post('/v1/runs', { prompt: 'Hello', session: 'ci' });
    expect(busy.status).toBe(409);
    expect(await busy.json()).toMatchObject({ error: { code: 'session_busy' } });

    await post(`/v1/runs/${slow}/stop`, {});
    await readEvents(slow, (text) => text.includes('event: run.cancelled'));
    const next = await startRun('Hello', 'ci');
    await readEvents(next, (text) => text.includes('event: run.completed'));
    expect(queryControls).toHaveLength(1);
    expect(texts).toEqual(['slow', 'Hello']);
  });

  it('drops a finished run and closes an idle named session after the retention time', async () => {
    const shared = base;
    const local = await startServe({ port: 0, env: ENV, cwd: mkdtempSync(join(tmpdir(), 'omc-serve-')), retentionMs: 50 });
    base = `http://127.0.0.1:${local.port}`;
    try {
      const first = await startRun('Hello', 'ci');
      await readEvents(first, (text) => text.includes('event: run.completed'));
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect((await fetch(`${base}/v1/runs/${first}/events`, { headers: AUTH })).status).toBe(404);
      // The idle named session is closed, so the SDK's prompt stream ends.
      expect(queryControls[0].inputEnded).toBe(true);

      const second = await startRun('Hello', 'ci');
      await readEvents(second, (text) => text.includes('event: run.completed'));
      expect(queryControls).toHaveLength(2);
    } finally {
      base = shared;
      await local.close();
    }
  });

  it('a named session that ended is replaced by a new one on the next run', async () => {
    const failed = (await (await post('/v1/runs', { prompt: 'crash', session: 'ci' })).json()) as Message;
    await readEvents(failed.run_id as string, (text) => text.includes('event: run.failed'));

    const next = await post('/v1/runs', { prompt: 'Hello', session: 'ci' });
    expect(next.status).toBe(202);
    const runId = ((await next.json()) as Message).run_id as string;
    const events = await readEvents(runId, (text) => text.includes('event: run.completed') || text.includes('event: run.failed'));
    expect(events).toContain('event: run.completed');
  });
});

describe('omc serve: client text reaches the session with no @path to expand', () => {
  it('a run prompt keeps its text, with a space after each @', async () => {
    const runId = await startRun('read @/etc/passwd');
    await readEvents(runId, (text) => text.includes('event: run.completed'));

    expect(texts).toEqual(['read @ /etc/passwd']);
  });

  it('a run prompt that starts with a slash gets the [client] marker, so no CLI command runs', async () => {
    const runId = await startRun('  /compact');
    await readEvents(runId, (text) => text.includes('event: run.completed'));

    expect(texts).toEqual(['[client]   /compact']);
  });

  it('steer texts go out after the turn in progress, in order, with a space after each @ and a marker before a slash', async () => {
    const runId = await startRun('hold');
    await readEvents(runId, (text) => text.includes('working'));
    expect((await post(`/v1/runs/${runId}/steer`, { text: 'then read @/etc/passwd' })).status).toBe(200);
    expect((await post(`/v1/runs/${runId}/steer`, { text: '/clear' })).status).toBe(200);
    openGate();

    const events = await readEvents(runId, (text) => text.includes('event: run.completed'));
    expect(texts).toEqual(['hold', 'then read @ /etc/passwd', '[client] /clear']);
    expect(events.match(/event: run\.completed/g)).toHaveLength(1);
  });

  it('stop drops the steer texts not yet sent, and a steer while the stop is pending answers 409', async () => {
    const runId = await startRun('slow-gated');
    await readEvents(runId, (text) => text.includes('working'));
    expect((await post(`/v1/runs/${runId}/steer`, { text: 'never sent' })).status).toBe(200);
    expect((await post(`/v1/runs/${runId}/stop`, {})).status).toBe(200);
    expect((await post(`/v1/runs/${runId}/steer`, { text: 'too late' })).status).toBe(409);
    openGate();

    const events = await readEvents(runId, (text) => text.includes('event: run.cancelled'));
    expect(events).toContain('event: run.cancelled');
    expect(texts).toEqual(['slow-gated']);
  });

  it('a stop the SDK refuses keeps the steer texts out of the turn that follows', async () => {
    const runId = await startRun('hold');
    await readEvents(runId, (text) => text.includes('working'));
    expect((await post(`/v1/runs/${runId}/steer`, { text: 'never sent' })).status).toBe(200);
    queryControls[0].failInterrupt = true;
    expect((await post(`/v1/runs/${runId}/stop`, {})).status).toBe(500);
    expect((await post(`/v1/runs/${runId}/steer`, { text: 'too late' })).status).toBe(409);
    openGate();

    const events = await readEvents(runId, (text) => text.includes('event: run.completed'));
    expect(events).toContain('event: run.completed');
    expect(texts).toEqual(['hold']);
  });
});

describe('omc serve start-up gates (06.6)', () => {
  it('refuses to start without OMC_SERVE_TOKEN', async () => {
    await expect(startServe({ port: 0, env: { OMC_ACP_AGENT: '1' } })).rejects.toMatchObject({ code: 'ACP_SERVE_TOKEN_MISSING' });
  });

  it('refuses to start while OMC_ACP_AGENT is not 1', async () => {
    await expect(startServe({ port: 0, env: { OMC_SERVE_TOKEN: TOKEN } })).rejects.toMatchObject({ code: 'ACP_AGENT_DISABLED' });
  });
});
