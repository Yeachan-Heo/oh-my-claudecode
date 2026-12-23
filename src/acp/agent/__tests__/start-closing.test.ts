import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import { AgentSession } from '../engine.js';
import { startServe } from '../http.js';
import { runAcpAgent } from '../protocol.js';
import { makeQuery, type Responder } from './helpers/agent-harness.js';

vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>()),
  query: vi.fn(),
}));

/** No turn runs in these tests: they check the session that starts, and whether it is closed or prompted. */
const respond: Responder = async function* () {};

const TOKEN = 'tk-start';
const SERVE_ENV = { OMC_ACP_AGENT: '1', OMC_SERVE_TOKEN: TOKEN };
const AUTH = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };

interface DelayedStart {
  calls: () => number;
  started: Array<{ prompt: MockInstance; close: MockInstance }>;
  release: () => void;
}

/**
 * Replaces AgentSession.start with a stand-in that waits until release() is called before it starts a
 * real session. Each session it starts has its prompt and close methods spied on.
 */
function delayStart(): DelayedStart {
  const real = AgentSession.start.bind(AgentSession);
  let calls = 0;
  let open = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    open = () => resolve();
  });
  const started: DelayedStart['started'] = [];
  vi.spyOn(AgentSession, 'start').mockImplementation(async (options) => {
    calls += 1;
    await gate;
    const session = await real(options);
    started.push({ prompt: vi.spyOn(session, 'prompt'), close: vi.spyOn(session, 'close') });
    return session;
  });
  return { calls: () => calls, started, release: () => open() };
}

/** Polls for up to two seconds: the server finishes its start-up work asynchronously. */
async function until(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !check(); attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
}

beforeEach(() => {
  vi.mocked(query).mockImplementation(((params: Parameters<typeof query>[0]) => makeQuery(params as never, respond)) as typeof query);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ACP agent closed while a session starts', () => {
  it('closes the session that finishes starting after the input ended, and sends it no prompt', async () => {
    const delayed = delayStart();
    const input = new PassThrough();
    const output = new PassThrough();
    const done = runAcpAgent({ input, output, env: { OMC_ACP_AGENT: '1' } });
    const cwd = mkdtempSync(join(tmpdir(), 'omc-acp-start-'));
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd, mcpServers: [] } })}\n`);
    await until(() => delayed.calls() === 1);
    input.end();
    await done;
    delayed.release();
    await until(() => delayed.started.length === 1 && delayed.started[0].close.mock.calls.length > 0);
    expect(delayed.started[0].close).toHaveBeenCalled();
    expect(delayed.started[0].prompt).not.toHaveBeenCalled();
  });
});

describe('omc serve closed or disconnected while a session starts', () => {
  it('a client that left while the chat session started gets no prompt', async () => {
    const delayed = delayStart();
    const local = await startServe({ port: 0, env: SERVE_ENV, cwd: mkdtempSync(join(tmpdir(), 'omc-serve-start-')) });
    try {
      const abort = new AbortController();
      const request = fetch(`http://127.0.0.1:${local.port}/v1/chat/completions`, {
        method: 'POST',
        headers: AUTH,
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
        signal: abort.signal,
      }).catch(() => undefined);
      await until(() => delayed.calls() === 1);
      abort.abort();
      await request;
      // The server records the closed socket on the event loop; give it a moment before the start finishes.
      await new Promise((resolve) => setTimeout(resolve, 50));
      delayed.release();
      await until(() => delayed.started.length === 1 && delayed.started[0].close.mock.calls.length > 0);
      expect(delayed.started[0].close).toHaveBeenCalled();
      expect(delayed.started[0].prompt).not.toHaveBeenCalled();
    } finally {
      await local.close();
    }
  });

  it('closing the server while a named session starts closes that session and starts no run', async () => {
    const delayed = delayStart();
    const local = await startServe({ port: 0, env: SERVE_ENV, cwd: mkdtempSync(join(tmpdir(), 'omc-serve-start-')) });
    const request = fetch(`http://127.0.0.1:${local.port}/v1/runs`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({ prompt: 'hi', session: 'named' }),
    }).catch(() => undefined);
    await until(() => delayed.calls() === 1);
    const closing = local.close();
    delayed.release();
    await until(() => delayed.started.length === 1 && delayed.started[0].close.mock.calls.length > 0);
    await closing;
    await request;
    expect(delayed.started[0].close).toHaveBeenCalled();
    expect(delayed.started[0].prompt).not.toHaveBeenCalled();
  });
});
