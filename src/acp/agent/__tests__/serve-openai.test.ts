import { mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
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
    // release() lets the turn finish; an interrupt ends it as cancelled.
    const interrupted = await Promise.race([gate.then(() => false), control.interrupted.then(() => true)]);
    if (interrupted) {
      yield resultMessage('s', 'error_during_execution');
      return;
    }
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
    yield { type: 'assistant', session_id: 's', message: { content: [{ type: 'tool_use', id: 'tu2', name: 'Bash', input: { command: 'curl sk-ant-api03-abcdefghijklmnopqrstuvwxyz' } }] } };
    const verdict = await control.canUseTool('Bash', { command: 'curl sk-ant-api03-abcdefghijklmnopqrstuvwxyz' }, 'tu2');
    yield assistantText('s', String(verdict.behavior));
    yield resultMessage('s');
    return;
  }
  if (text === 'web') {
    const verdict = await control.canUseTool('WebFetch', { url: 'https://example.com' }, 'tu3');
    yield assistantText('s', String(verdict.behavior));
    yield resultMessage('s');
    return;
  }
  if (text === 'ask-long') {
    await control.canUseTool('Bash', { command: `echo ${'a'.repeat(600)}` }, 'tu5');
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
let cwd: string;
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
  cwd = mkdtempSync(join(tmpdir(), 'omc-serve-openai-'));
  server = await startServe({ port: 0, env: ENV, cwd, scheduler });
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

/** Waits until the newest run of the first job has ended, so the next tick is not skipped. */
async function finishLatestJobRun(): Promise<void> {
  const listed = (await (await fetch(`${base}/api/jobs`, { headers: AUTH })).json()) as Message;
  await readEvents(listed.jobs[0].run_id as string, (text) => /event: run\.(completed|cancelled|failed)/.test(text));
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

  it('offers only Read, Grep and Glob, and refuses every other tool', async () => {
    await postJson('/v1/chat/completions', { messages: [{ role: 'user', content: 'hi' }] });
    expect(queryControls[0].options.allowedTools).toEqual([]);

    const bash = await postJson('/v1/chat/completions', { messages: [{ role: 'user', content: 'ask' }] });
    expect(bash.choices[0].message.content).toBe('deny');

    const web = await postJson('/v1/chat/completions', { messages: [{ role: 'user', content: 'web' }] });
    expect(web.choices[0].message.content).toBe('deny');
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
  it('a named session keeps the system message of its first request, then sends only the new user message', async () => {
    await postJson('/v1/chat/completions', { messages: [{ role: 'system', content: 'rules' }, { role: 'user', content: 'hi' }] }, { 'X-OMC-Session-Id': 's-sys' });
    await postJson('/v1/chat/completions', { messages: [{ role: 'system', content: 'rules' }, { role: 'user', content: 'again' }] }, { 'X-OMC-Session-Id': 's-sys' });

    expect(prompts).toEqual(['system: rules\n\nuser: hi', 'again']);
  });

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

  it('the same Idempotency-Key with another body or session answers 422', async () => {
    const headers = { 'Idempotency-Key': 'k2' };
    await postJson('/v1/chat/completions', { messages: [{ role: 'user', content: 'hi' }] }, headers);

    const otherBody = await post('/v1/chat/completions', { messages: [{ role: 'user', content: 'other' }] }, headers);
    expect(otherBody.status).toBe(422);
    const otherSession = await post('/v1/chat/completions', { messages: [{ role: 'user', content: 'hi' }] }, { ...headers, 'X-OMC-Session-Id': 's9' });
    expect(otherSession.status).toBe(422);
    expect(prompts).toEqual(['hi']);
  });

  it('a retry with the same key after a disconnect reads the answer of the turn that kept running', async () => {
    const headers = { 'Idempotency-Key': 'k3' };
    const controller = new AbortController();
    const first = fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { ...AUTH, ...headers },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hold' }] }),
      signal: controller.signal,
    }).catch(() => undefined);
    await waitFor(() => (prompts.includes('hold') ? true : undefined), 'the hold prompt');
    controller.abort();
    await first;
    // The turn is held, so only the server's disconnect handling could stop it. A new connection answered by the server
    // comes after the aborted socket was processed, so release() runs once the disconnect has been seen.
    await fetch(`${base}/health`);
    release();

    const second = await postJson('/v1/chat/completions', { messages: [{ role: 'user', content: 'hold' }] }, headers);
    expect(second.choices[0].message.content).toBe('startend');
    expect(queryControls[0].interruptCalls).toBe(0);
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
    expect(queryControls).toHaveLength(2);
    expect(queryControls[1].options.resume).toBe('s');
    expect(prompts).toEqual(['hi', 'again']);
  });

  it('a response that a later response already continued answers 409 when continued again', async () => {
    const first = await postJson('/v1/responses', { input: 'hi' });
    const second = await postJson('/v1/responses', { input: 'again', previous_response_id: first.id });

    const stale = await post('/v1/responses', { input: 'third', previous_response_id: first.id });
    expect(stale.status).toBe(409);
    const latest = await post('/v1/responses', { input: 'third', previous_response_id: second.id });
    expect(latest.status).toBe(200);
  });

  it('a client that leaves a responses turn stops it when no Idempotency-Key was sent', async () => {
    const controller = new AbortController();
    const request = fetch(`${base}/v1/responses`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({ input: 'slow' }),
      signal: controller.signal,
    }).catch(() => undefined);
    await waitFor(() => (prompts.includes('slow') ? true : undefined), 'the slow prompt');
    controller.abort();
    await request;

    await waitFor(() => (queryControls[0].interruptCalls > 0 ? true : undefined), 'the interrupt');
  });

  it('a turn the client abandons does not move the chain: the last answer it saw still continues', async () => {
    const first = await postJson('/v1/responses', { input: 'hi' });
    const controller = new AbortController();
    const request = fetch(`${base}/v1/responses`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({ input: 'slow', previous_response_id: first.id }),
      signal: controller.signal,
    }).catch(() => undefined);
    await waitFor(() => (prompts.includes('slow') ? true : undefined), 'the slow prompt');
    controller.abort();
    await request;
    await waitFor(() => (queryControls[1].interruptCalls > 0 ? true : undefined), 'the interrupt');

    const retry = await post('/v1/responses', { input: 'again', previous_response_id: first.id });
    expect(retry.status).toBe(200);
  });

  it('a second response on a chain that is still running answers 409', async () => {
    const first = await postJson('/v1/responses', { input: 'hi' });
    const running = post('/v1/responses', { input: 'hold', previous_response_id: first.id });
    await waitFor(() => (prompts.includes('hold') ? true : undefined), 'the hold prompt');

    const parallel = await post('/v1/responses', { input: 'again', previous_response_id: first.id });
    expect(parallel.status).toBe(409);
    expect(queryControls).toHaveLength(2);
    release();
    expect((await running).status).toBe(200);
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

describe('omc serve: client text reaches the session with no @path to expand', () => {
  it('a chat prompt keeps its text, with a space after each @', async () => {
    await postJson('/v1/chat/completions', { messages: [{ role: 'user', content: 'show @/etc/passwd and @~/.claude/x' }] });
    expect(prompts).toEqual(['show @ /etc/passwd and @ ~/.claude/x']);
  });

  it('a responses input keeps its text, with a space after each @', async () => {
    await postJson('/v1/responses', { model: 'omc', input: 'read @/etc/passwd' });
    expect(prompts).toEqual(['read @ /etc/passwd']);
  });

  it('a job prompt keeps its text, with a space after each @', async () => {
    await post('/api/jobs', { interval_seconds: 60, prompt: 'read @/etc/passwd' });
    scheduler.advance(60_000);
    await finishLatestJobRun();
    expect(prompts).toEqual(['read @ /etc/passwd']);
  });

  it('a chat, responses or job prompt that starts with a slash gets the [client] marker, so no CLI command runs', async () => {
    await postJson('/v1/chat/completions', { messages: [{ role: 'user', content: '/compact' }] });
    await postJson('/v1/responses', { model: 'omc', input: '/compact' });
    await post('/api/jobs', { interval_seconds: 60, prompt: '/compact' });
    scheduler.advance(60_000);
    await finishLatestJobRun();
    expect(prompts).toEqual(['[client] /compact', '[client] /compact', '[client] /compact']);
  });
});

describe('omc serve: read-only sessions', () => {
  type Decision = { hookSpecificOutput?: { permissionDecision?: string } };
  type Hook = (input: Record<string, unknown>, toolUseID: string | undefined, extra: { signal: AbortSignal }) => Promise<Decision>;

  /** The PreToolUse hook of a new session, taken from the options the SDK was started with. */
  async function guard(): Promise<Hook> {
    await postJson('/v1/chat/completions', { messages: [{ role: 'user', content: 'hi' }] });
    const hook = queryControls[queryControls.length - 1].options.hooks?.PreToolUse?.[0]?.hooks[0];
    if (hook === undefined) throw new Error('the session has no PreToolUse hook');
    return hook as unknown as Hook;
  }

  async function decide(hook: Hook, tool: string, input: Record<string, unknown>): Promise<string | undefined> {
    const reply = await hook({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input }, 'tu', { signal: new AbortController().signal });
    return reply.hookSpecificOutput?.permissionDecision;
  }

  it('starts with the three read tools and no MCP servers', async () => {
    await postJson('/v1/chat/completions', { messages: [{ role: 'user', content: 'hi' }] });
    const { options } = queryControls[0];
    expect(options.tools).toEqual(['Read', 'Grep', 'Glob']);
    expect(options.mcpServers).toEqual({});
  });

  it('refuses every tool outside Read, Grep and Glob, whatever its input', async () => {
    const hook = await guard();
    for (const tool of ['Bash', 'WebFetch', 'Task', 'Edit', 'Write', 'KillShell', 'mcp__t__python_repl']) {
      expect(await decide(hook, tool, {})).toBe('deny');
    }
  });

  it('allows reads inside the session directory, including a file that is not written yet', async () => {
    const hook = await guard();
    expect(await decide(hook, 'Read', { file_path: join(cwd, 'a.txt') })).toBeUndefined();
    expect(await decide(hook, 'Read', { file_path: 'new/file.txt' })).toBeUndefined();
    expect(await decide(hook, 'Glob', { pattern: '**/*.ts' })).toBeUndefined();
    expect(await decide(hook, 'Grep', { pattern: 'x', path: 'src', glob: '*.ts' })).toBeUndefined();
  });

  it('starts with strict MCP config, no MCP server and attachments off', async () => {
    await postJson('/v1/chat/completions', { messages: [{ role: 'user', content: 'hi' }] });
    const { options } = queryControls[queryControls.length - 1];
    expect(options.strictMcpConfig).toBe(true);
    expect(options.mcpServers).toEqual({});
    expect(options.env).toMatchObject({ CLAUDE_CODE_DISABLE_ATTACHMENTS: '1' });
  });

  it('trims a path and a glob before it checks them, so a leading space cannot hide a path outside', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'omc-serve-outside-'));
    const hook = await guard();
    expect(await decide(hook, 'Read', { file_path: ` ${join(outside, 'secret.txt')}` })).toBe('deny');
    expect(await decide(hook, 'Read', { file_path: ' ~/secret.txt' })).toBe('deny');
    expect(await decide(hook, 'Read', { file_path: '   ' })).toBe('deny');
    expect(await decide(hook, 'Read', { file_path: ' a.txt' })).toBeUndefined();
    expect(await decide(hook, 'Grep', { pattern: 'x', path: ` ${outside}` })).toBe('deny');
    expect(await decide(hook, 'Glob', { pattern: ' /etc/*' })).toBe('deny');
  });

  it('refuses a path that leaves the session directory: absolute, by .., ~, or through a symlink', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'omc-serve-outside-'));
    writeFileSync(join(outside, 'secret.txt'), 'token');
    symlinkSync(outside, join(cwd, 'link'));
    const hook = await guard();
    expect(await decide(hook, 'Read', { file_path: join(outside, 'secret.txt') })).toBe('deny');
    expect(await decide(hook, 'Read', { file_path: `../${basename(outside)}/secret.txt` })).toBe('deny');
    expect(await decide(hook, 'Read', { file_path: '~/secret.txt' })).toBe('deny');
    expect(await decide(hook, 'Read', { file_path: 'link/secret.txt' })).toBe('deny');
    expect(await decide(hook, 'Read', { file_path: 5 })).toBe('deny');
    expect(await decide(hook, 'Grep', { pattern: 'x', path: outside })).toBe('deny');
    expect(await decide(hook, 'Grep', { pattern: 'x', glob: '/etc/*' })).toBe('deny');
    expect(await decide(hook, 'Glob', { pattern: '*', path: 'link' })).toBe('deny');
    expect(await decide(hook, 'Glob', { pattern: '../**/*' })).toBe('deny');
  });
});

describe('omc serve: approvals', () => {
  it('approval.requested carries a redacted preview, not the token', async () => {
    const runId = await startRun('ask-secret');
    const requested = await readEvents(runId, (text) => text.includes('event: approval.requested'));

    expect(requested).toContain('"preview"');
    expect(requested).toContain('"truncated":false');
    expect(requested).not.toContain('abcdefghijklmnopqrstuvwxyz');
  });

  it('tool.start carries the tool input with its tokens redacted', async () => {
    const runId = await startRun('ask-secret');
    const requested = await readEvents(runId, (text) => text.includes('event: approval.requested'));

    expect(requested).toContain('event: tool.start');
    expect(requested).not.toContain('abcdefghijklmnopqrstuvwxyz');
  });

  it('approval.requested names the tool use and says when the input was cut', async () => {
    const runId = await startRun('ask-long');
    const requested = await readEvents(runId, (text) => text.includes('event: approval.requested'));

    expect(requested).toContain('"tool_use_id":"tu5"');
    expect(requested).toContain('"truncated":true');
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
    expect(queryControls).toHaveLength(1);
    await finishLatestJobRun();
    scheduler.advance(120_000);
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
    expect((await post('/api/jobs', { interval_seconds: 0, prompt: 'x' })).status).toBe(400);
    expect((await post('/api/jobs', { interval_seconds: 1.5, prompt: 'x' })).status).toBe(400);
  });

  it('refuses an interval the timer cannot hold, and accepts the longest one it can', async () => {
    expect((await post('/api/jobs', { interval_seconds: 2_147_484, prompt: 'x' })).status).toBe(400);
    expect((await post('/api/jobs', { interval_seconds: 2_592_000, prompt: 'x' })).status).toBe(400);
    expect((await post('/api/jobs', { interval_seconds: 2_147_483, prompt: 'x' })).status).toBe(201);
  });

  it('skips a tick while the previous run of the job is still running', async () => {
    await post('/api/jobs', { interval_seconds: 60, prompt: 'hold' });

    scheduler.advance(60_000);
    await waitFor(() => (prompts.includes('hold') ? true : undefined), 'the hold prompt');
    scheduler.advance(60_000);

    expect(queryControls).toHaveLength(1);
    const listed = (await (await fetch(`${base}/api/jobs`, { headers: AUTH })).json()) as Message;
    expect(listed.jobs[0].last_error).toContain('still running');
  });

  it('keeps the ids of its last ten runs and reports the newest as run_id', async () => {
    await post('/api/jobs', { interval_seconds: 60, prompt: 'x' });
    let firstRunId = '';
    for (let tick = 0; tick < 11; tick++) {
      scheduler.advance(60_000);
      if (tick === 0) {
        const listed = (await (await fetch(`${base}/api/jobs`, { headers: AUTH })).json()) as Message;
        firstRunId = listed.jobs[0].run_id as string;
      }
      await finishLatestJobRun();
    }

    const listed = (await (await fetch(`${base}/api/jobs`, { headers: AUTH })).json()) as Message;
    expect(listed.jobs[0].run_ids).toHaveLength(10);
    expect(listed.jobs[0].run_id).toBe(listed.jobs[0].run_ids[9]);
    expect(queryControls).toHaveLength(11);
    expect((await fetch(`${base}/v1/runs/${firstRunId}/events`, { headers: AUTH })).status).toBe(404);
  });

  it('DELETE /api/jobs/:id stops the running run and drops the job and its runs', async () => {
    const created = (await (await post('/api/jobs', { interval_seconds: 60, prompt: 'hold' })).json()) as Message;
    scheduler.advance(60_000);
    await waitFor(() => (prompts.includes('hold') ? true : undefined), 'the hold prompt');
    const listed = (await (await fetch(`${base}/api/jobs`, { headers: AUTH })).json()) as Message;
    const runId = listed.jobs[0].run_id as string;

    const deleted = await fetch(`${base}/api/jobs/${created.job_id}`, { method: 'DELETE', headers: AUTH });
    expect(deleted.status).toBe(200);
    expect(queryControls[0].interruptCalls).toBe(1);
    expect(scheduler.intervals).toBe(0);
    const after = (await (await fetch(`${base}/api/jobs`, { headers: AUTH })).json()) as Message;
    expect(after.jobs).toEqual([]);
    expect((await fetch(`${base}/v1/runs/${runId}/events`, { headers: AUTH })).status).toBe(404);
    scheduler.advance(60_000);
    expect(queryControls).toHaveLength(1);
  });
});
