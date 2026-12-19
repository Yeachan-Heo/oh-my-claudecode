import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DapSpawnSpec } from '../dap-client.js';
import {
  currentSession,
  DebugSession,
  IDLE_TIMEOUT_MS,
  setActiveSession,
  shutdownDebugSessions,
} from '../session.js';
import { FAKE_ADAPTER } from './fake-dap-adapter.js';

let work: string;
let spec: DapSpawnSpec;

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), 'omc-debug-session-'));
  const fakePath = join(work, 'fake-adapter.mjs');
  writeFileSync(fakePath, FAKE_ADAPTER);
  spec = { name: 'fake', command: process.execPath, args: [fakePath], cwd: work, connectMode: 'stdio' };
});

afterEach(() => {
  vi.useRealTimers();
  shutdownDebugSessions();
});

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

describe('debug session', () => {
  it('opens against the adapter, and talks to it through its client', async () => {
    const session = await DebugSession.open(spec);
    setActiveSession(session);

    expect(session.adapter).toBe('fake');
    expect(session.isLive).toBe(true);
    const body = (await session.client.request('initialize', { adapterID: 'omc' })) as { supportsConfigurationDoneRequest?: boolean };
    expect(body.supportsConfigurationDoneRequest).toBe(true);
  });

  it('records a stop, then forgets it when the program continues', async () => {
    const session = await DebugSession.open(spec);
    setActiveSession(session);

    session.handleEvent({ event: 'stopped', body: { reason: 'breakpoint', threadId: 7 } });
    expect(session.state).toBe('stopped');
    expect(session.stopReason).toBe('breakpoint');
    expect(session.stoppedThreadId).toBe(7);

    session.handleEvent({ event: 'continued', body: { threadId: 7 } });
    expect(session.state).toBe('running');
    expect(session.stopReason).toBeUndefined();
    expect(session.stoppedThreadId).toBeUndefined();
  });

  it('keeps the program output, and drops the oldest bytes past the cap', async () => {
    const session = await DebugSession.open(spec);
    setActiveSession(session);

    session.handleEvent({ event: 'output', body: { category: 'stdout', output: 'first\n' } });
    session.handleEvent({ event: 'output', body: { category: 'stdout', output: 'second\n' } });
    expect(session.outputText()).toBe('first\nsecond\n');

    const chunk = 'a'.repeat(100 * 1024);
    session.handleEvent({ event: 'output', body: { category: 'stdout', output: chunk } });
    session.handleEvent({ event: 'output', body: { category: 'stdout', output: chunk } });
    expect(Buffer.byteLength(session.outputText())).toBeLessThanOrEqual(128 * 1024);
    expect(session.outputText().endsWith('a'.repeat(1024))).toBe(true);
  });

  it('closes an idle session after IDLE_TIMEOUT_MS without a tool call', async () => {
    vi.useFakeTimers();
    const session = await DebugSession.open(spec);
    setActiveSession(session);

    // The check runs every 30 s, and the session is closed by the first check after the limit.
    vi.advanceTimersByTime(IDLE_TIMEOUT_MS);
    expect(currentSession()).toBe(session);

    vi.advanceTimersByTime(30_000);
    expect(currentSession()).toBeNull();
    expect(session.state).toBe('terminated');
    expect(session.client.isClosed).toBe(true);
  });

  it('shutdown closes the adapter of the live session', async () => {
    const session = await DebugSession.open(spec);
    setActiveSession(session);

    shutdownDebugSessions();

    expect(currentSession()).toBeNull();
    expect(session.isLive).toBe(false);
    expect(session.client.isClosed).toBe(true);
  });
});
