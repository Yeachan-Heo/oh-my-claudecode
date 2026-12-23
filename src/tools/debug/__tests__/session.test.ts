import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DapSpawnSpec } from '../dap-client.js';
import {
  assertNoLiveSession,
  beginSessionStart,
  currentSession,
  DebugSession,
  endSession,
  IDLE_TIMEOUT_MS,
  releaseSessionStart,
  requireSession,
  setActiveSession,
  shutdownDebugSessions,
} from '../session.js';
import { FAKE_ADAPTER } from './fake-dap-adapter.js';

let work: string;
let spec: DapSpawnSpec;
let fakePath: string;

/** Activate `session` through a fresh start reservation, as a launch does. */
function activate(session: DebugSession): void {
  setActiveSession(beginSessionStart(), session);
}

/** Whether the process is alive; signal 0 checks existence without sending a signal. */
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), 'omc-debug-session-'));
  fakePath = join(work, 'fake-adapter.mjs');
  writeFileSync(fakePath, FAKE_ADAPTER);
  spec = { name: 'fake', command: process.execPath, args: [fakePath], cwd: work, connectMode: 'stdio' };
});

afterEach(async () => {
  vi.useRealTimers();
  await shutdownDebugSessions();
});

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('debug session', () => {
  it('opens against the adapter, and talks to it through its client', async () => {
    const session = await DebugSession.open(spec);
    activate(session);

    expect(session.adapter).toBe('fake');
    expect(session.isLive).toBe(true);
    const body = (await session.client.request('initialize', { adapterID: 'omc' })) as { supportsConfigurationDoneRequest?: boolean };
    expect(body.supportsConfigurationDoneRequest).toBe(true);
  });

  it('records a stop, then forgets it when the program continues', async () => {
    const session = await DebugSession.open(spec);
    activate(session);

    session.handleEvent({ event: 'stopped', body: { reason: 'breakpoint', threadId: 7 } });
    expect(session.state).toBe('stopped');
    expect(session.stopReason).toBe('breakpoint');
    expect(session.stoppedThreadId).toBe(7);

    session.handleEvent({ event: 'continued', body: { threadId: 7 } });
    expect(session.state).toBe('running');
    expect(session.stopReason).toBeUndefined();
    expect(session.stoppedThreadId).toBeUndefined();
  });

  it('keeps a stopped thread when a different thread continues', async () => {
    const session = await DebugSession.open(spec);
    activate(session);

    session.handleEvent({ event: 'stopped', body: { reason: 'breakpoint', threadId: 7 } });
    session.handleEvent({ event: 'continued', body: { threadId: 8, allThreadsContinued: false } });

    expect(session.state).toBe('stopped');
    expect(session.stoppedThreadId).toBe(7);
    expect(session.stopReason).toBe('breakpoint');

    session.handleEvent({ event: 'continued', body: { threadId: 7 } });
    expect(session.state).toBe('running');
    expect(session.stoppedThreadId).toBeUndefined();
  });

  it('treats an omitted allThreadsContinued as all threads', async () => {
    const session = await DebugSession.open(spec);
    activate(session);

    session.handleEvent({ event: 'stopped', body: { reason: 'breakpoint', threadId: 7 } });
    session.handleEvent({ event: 'continued', body: { threadId: 8 } });

    expect(session.state).toBe('running');
    expect(session.stoppedThreadId).toBeUndefined();
  });

  it('clears the stop when all threads continued', async () => {
    const session = await DebugSession.open(spec);
    activate(session);

    session.handleEvent({ event: 'stopped', body: { reason: 'step', threadId: 9 } });
    session.handleEvent({ event: 'continued', body: { threadId: 8, allThreadsContinued: true } });

    expect(session.state).toBe('running');
    expect(session.stoppedThreadId).toBeUndefined();
  });

  it('keeps the program output, and drops the oldest bytes past the cap', async () => {
    const session = await DebugSession.open(spec);
    activate(session);

    session.handleEvent({ event: 'output', body: { category: 'stdout', output: 'first\n' } });
    session.handleEvent({ event: 'output', body: { category: 'stdout', output: 'second\n' } });
    expect(session.outputText()).toBe('first\nsecond\n');

    const chunk = 'a'.repeat(100 * 1024);
    session.handleEvent({ event: 'output', body: { category: 'stdout', output: chunk } });
    session.handleEvent({ event: 'output', body: { category: 'stdout', output: chunk } });
    expect(Buffer.byteLength(session.outputText())).toBeLessThanOrEqual(128 * 1024);
    expect(session.outputText().endsWith('a'.repeat(1024))).toBe(true);
  });

  it('trims only the excess bytes from older chunks when a new event pushes past the cap', async () => {
    const session = await DebugSession.open(spec);
    activate(session);

    const older = 'a'.repeat(100 * 1024);
    const newer = 'b'.repeat(50 * 1024);
    session.handleEvent({ event: 'output', body: { category: 'stdout', output: older } });
    session.handleEvent({ event: 'output', body: { category: 'stdout', output: newer } });

    // 150 KiB total: the newest 128 KiB are the last 78 KiB of the older event plus all of the newer one.
    expect(session.outputText()).toBe('a'.repeat(78 * 1024) + newer);
    expect(Buffer.byteLength(session.outputText())).toBe(128 * 1024);
  });

  it('keeps the newest bytes across many small output events', async () => {
    const session = await DebugSession.open(spec);
    activate(session);

    const chunks = Array.from({ length: 140 }, (_, i) => String(i % 10).repeat(1024));
    for (const output of chunks) session.handleEvent({ event: 'output', body: { category: 'stdout', output } });

    // 140 KiB in 1 KiB events: the cap keeps the newest 128 chunks, and the head index evicts without shifting.
    expect(session.outputText()).toBe(chunks.slice(12).join(''));
  });

  it('reads the retained output when many one-byte chunks fill the cap', async () => {
    const session = await DebugSession.open(spec);
    activate(session);

    for (let i = 0; i < 128 * 1024; i++) {
      session.handleEvent({ event: 'output', body: { category: 'stdout', output: 'a' } });
    }

    expect(Buffer.byteLength(session.outputText())).toBe(128 * 1024);
  });

  it('keeps the exact tail when the consumed chunks are compacted', async () => {
    const session = await DebugSession.open(spec);
    activate(session);

    const chunks = Array.from({ length: 2_000 }, (_, i) => String(i % 10).repeat(1024));
    chunks.push('z'.repeat(500));
    for (const output of chunks) session.handleEvent({ event: 'output', body: { category: 'stdout', output } });

    // 1872 whole chunks are consumed and the surviving head is 500 bytes in, which reaches the compaction branch.
    expect(session.outputText()).toBe(chunks.join('').slice(-128 * 1024));
  });

  it('does not pin the discarded prefix of an oversized output event', async () => {
    const session = await DebugSession.open(spec);
    activate(session);

    session.handleEvent({ event: 'output', body: { category: 'stdout', output: 'a'.repeat(16 * 1024 * 1024) + 'tail' } });

    // White-box: the retained buffer is bounded, not a subarray of the 16 MiB event.
    const chunks = (session as unknown as { outputChunks: Buffer[] }).outputChunks;
    expect(chunks[0].length).toBeLessThanOrEqual(128 * 1024);
    expect(Buffer.byteLength(session.outputText())).toBe(128 * 1024);
    expect(session.outputText().endsWith('tail')).toBe(true);
  });

  it('drops older output when an oversized event is cut on a character boundary', async () => {
    const session = await DebugSession.open(spec);
    activate(session);

    session.handleEvent({ event: 'output', body: { category: 'stdout', output: 'old' } });
    session.handleEvent({ event: 'output', body: { category: 'stdout', output: '😀' + 'a'.repeat(131_069) } });

    // The cut drops the 4-byte emoji, and the retained tail must not be preceded by older output.
    expect(session.outputText()).toBe('a'.repeat(131_069));
  });

  it('trims one output event larger than the cap to its newest bytes', async () => {
    const session = await DebugSession.open(spec);
    activate(session);

    session.handleEvent({ event: 'output', body: { category: 'stdout', output: `head${'z'.repeat(200 * 1024)}tail` } });

    expect(Buffer.byteLength(session.outputText())).toBeLessThanOrEqual(128 * 1024);
    expect(session.outputText().endsWith('tail')).toBe(true);
  });

  it.each(['terminated', 'exited'])('a %s event makes the session not live', async (event) => {
    const session = await DebugSession.open(spec);

    session.handleEvent({ event, body: {} });

    expect(session.isLive).toBe(false);
    await session.dispose();
  });

  it('disconnects a terminated adapter but keeps its captured output', async () => {
    const session = await DebugSession.open(spec);
    activate(session);
    session.handleEvent({ event: 'output', body: { category: 'stdout', output: 'kept\n' } });
    const request = vi.spyOn(session.client, 'request');

    session.handleEvent({ event: 'terminated', body: {} });

    expect(request).toHaveBeenCalledWith('disconnect', { terminateDebuggee: true }, expect.any(Number));
    await vi.waitFor(() => expect(session.client.isClosed).toBe(true));
    expect(session.outputText()).toBe('kept\n');
  });

  it('does not dispose on exited, so output that follows is still kept, and disposes on terminated', async () => {
    const session = await DebugSession.open(spec);
    activate(session);
    const request = vi.spyOn(session.client, 'request');

    session.handleEvent({ event: 'exited', body: { exitCode: 0 } });
    session.handleEvent({ event: 'output', body: { category: 'stdout', output: 'after exit\n' } });

    expect(request).not.toHaveBeenCalled();
    expect(session.outputText()).toContain('after exit\n');

    session.handleEvent({ event: 'terminated', body: {} });
    await vi.waitFor(() => expect(session.client.isClosed).toBe(true));
    expect(session.outputText()).toContain('after exit\n');
  });

  it('does not retain empty output chunks', async () => {
    const session = await DebugSession.open(spec);
    activate(session);

    for (let i = 0; i < 10_000; i++) {
      session.handleEvent({ event: 'output', body: { category: 'stdout', output: '' } });
    }

    expect(session.outputText()).toBe('');
    // White-box: an empty chunk would sit in this array forever, because it adds nothing to outputBytes.
    expect((session as unknown as { outputChunks: unknown[] }).outputChunks).toHaveLength(0);
  });

  it(
    'waits for the adapter process when it stays up after an acknowledged disconnect',
    async () => {
      const pidFile = join(work, 'stay.pid');
      const session = await DebugSession.open({
        ...spec,
        name: 'stay',
        args: [fakePath, '--stay-after-disconnect', '--ignore-sigterm', '--pid-file', pidFile],
      });
      await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true));
      const pid = Number(readFileSync(pidFile, 'utf8'));

      await session.dispose();

      expect(isRunning(pid)).toBe(false);
    },
    10_000,
  );

  it(
    'times out a silent disconnect and still stops the adapter',
    async () => {
      const pidFile = join(work, 'silent.pid');
      const session = await DebugSession.open({
        ...spec,
        name: 'silent',
        args: [fakePath, '--silent-disconnect', '--ignore-sigterm', '--pid-file', pidFile],
      });
      await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true));
      const pid = Number(readFileSync(pidFile, 'utf8'));

      await session.dispose();

      expect(session.client.isClosed).toBe(true);
      expect(isRunning(pid)).toBe(false);
    },
    15_000,
  );

  it('refuses to activate a session whose start began before shutdown, and closes it', async () => {
    const current = await DebugSession.open(spec);
    activate(current);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(current.client, 'request').mockImplementation(async () => {
      await gate;
      return {};
    });

    // Ending the terminated session starts its disconnect, which waits on the gate; the reservation is taken after that.
    current.handleEvent({ event: 'terminated', body: {} });
    const reservation = beginSessionStart();
    const shutdown = shutdownDebugSessions();
    await Promise.resolve();
    const late = await DebugSession.open(spec);

    expect(() => setActiveSession(reservation, late)).toThrow('no longer reserved');
    await vi.waitFor(() => expect(late.client.isClosed).toBe(true));

    release();
    await shutdown;
    expect(currentSession()).toBeNull();
  });

  it('keeps an earlier stopped thread when the latest stop resumes', async () => {
    const session = await DebugSession.open(spec);
    activate(session);

    session.handleEvent({ event: 'stopped', body: { reason: 'breakpoint', threadId: 7 } });
    session.handleEvent({ event: 'stopped', body: { reason: 'step', threadId: 8 } });
    session.handleEvent({ event: 'continued', body: { threadId: 8, allThreadsContinued: false } });

    expect(session.state).toBe('stopped');
    expect(session.stoppedThreadId).toBe(7);
    expect(session.stopReason).toBe('breakpoint');
  });

  it('marks the session terminated when the client closes without a DAP event', async () => {
    const session = await DebugSession.open(spec);
    activate(session);
    session.handleEvent({ event: 'stopped', body: { reason: 'breakpoint', threadId: 7 } });

    await session.client.dispose();

    expect(session.state).toBe('terminated');
    expect(session.stoppedThreadId).toBeUndefined();
    expect(session.stopReason).toBeUndefined();
    expect(session.isLive).toBe(false);
  });

  it('keeps the session stopped when an all-thread stop resumes one thread', async () => {
    const session = await DebugSession.open(spec);
    activate(session);

    session.handleEvent({ event: 'stopped', body: { reason: 'breakpoint', threadId: 7, allThreadsStopped: true } });
    session.handleEvent({ event: 'continued', body: { threadId: 7, allThreadsContinued: false } });

    expect(session.state).toBe('stopped');
    expect(session.stoppedThreadId).toBeUndefined();
  });

  it('clears cached frames when the tracked stop moves to another thread', async () => {
    const session = await DebugSession.open(spec);
    activate(session);

    session.handleEvent({ event: 'stopped', body: { reason: 'breakpoint', threadId: 7 } });
    session.handleEvent({ event: 'stopped', body: { reason: 'step', threadId: 8 } });
    session.frames = [{ id: 2, instructionPointerReference: '0x2' }];
    session.handleEvent({ event: 'continued', body: { threadId: 8, allThreadsContinued: false } });

    expect(session.stoppedThreadId).toBe(7);
    expect(session.frames).toEqual([]);
  });

  it('reconciles a client that closed before the session is constructed', async () => {
    // Run open() inside the callback: the child error on nextTick then fires before open resumes.
    const session = await new Promise<DebugSession>((resolve, reject) => {
      setImmediate(() => {
        DebugSession.open({
          name: 'missing-adapter',
          command: join(work, 'missing-adapter'),
          args: [],
          cwd: work,
          connectMode: 'stdio',
        }).then(resolve, reject);
      });
    });

    expect(session.client.isClosed).toBe(true);
    expect(session.state).toBe('terminated');
  });

  it('does not leave a rejected fire-and-forget disposal unhandled', async () => {
    const session = await DebugSession.open(spec);
    activate(session);
    vi.spyOn(session.client, 'dispose').mockRejectedValue(new Error('cleanup failed'));

    session.handleEvent({ event: 'terminated', body: {} });
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));

    assertNoLiveSession();
    expect(currentSession()).toBeNull();
  });

  it('shutdown waits for a disposal that the idle check started', async () => {
    vi.useFakeTimers();
    const session = await DebugSession.open(spec);
    activate(session);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(session.client, 'request').mockImplementation(async () => {
      await gate;
      return {};
    });

    // The idle check starts endSession without waiting; active is cleared before the disconnect resolves.
    vi.advanceTimersByTime(IDLE_TIMEOUT_MS + 30_000);
    expect(currentSession()).toBeNull();
    expect(session.client.isClosed).toBe(false);

    let shutdownDone = false;
    const shutdown = shutdownDebugSessions().then(() => {
      shutdownDone = true;
    });
    await Promise.resolve();
    expect(shutdownDone).toBe(false);

    release();
    await shutdown;
    expect(shutdownDone).toBe(true);
    expect(session.client.isClosed).toBe(true);
  });

  it('closes an idle session after IDLE_TIMEOUT_MS without a tool call', async () => {
    vi.useFakeTimers();
    const session = await DebugSession.open(spec);
    activate(session);

    // The check runs every 30 s, and the session is closed by the first check after the limit.
    vi.advanceTimersByTime(IDLE_TIMEOUT_MS);
    expect(currentSession()).toBe(session);

    vi.advanceTimersByTime(30_000);
    expect(currentSession()).toBeNull();
    expect(session.state).toBe('terminated');
    await vi.waitFor(() => expect(session.client.isClosed).toBe(true));
  });

  it('requireSession throws without a session, and a tool call keeps the session alive past the idle limit', async () => {
    expect(() => requireSession()).toThrow('No active debug session');
    vi.useFakeTimers();
    const session = await DebugSession.open(spec);
    activate(session);

    vi.advanceTimersByTime(IDLE_TIMEOUT_MS - 60_000);
    expect(requireSession()).toBe(session);
    vi.advanceTimersByTime(IDLE_TIMEOUT_MS - 60_000);

    expect(currentSession()).toBe(session);
    expect(session.isLive).toBe(true);
  });

  it('assertNoLiveSession refuses while the session is live, and forgets a dead one', async () => {
    const session = await DebugSession.open(spec);
    activate(session);

    expect(() => assertNoLiveSession()).toThrow('still active');
    expect(currentSession()).toBe(session);

    session.handleEvent({ event: 'terminated', body: {} });
    expect(() => assertNoLiveSession()).not.toThrow();
    expect(currentSession()).toBeNull();
    await vi.waitFor(() => expect(session.client.isClosed).toBe(true));
  });

  it('refuses a second start while the first one is still opening', () => {
    const first = beginSessionStart();
    try {
      expect(() => beginSessionStart()).toThrow('already starting');
      expect(() => assertNoLiveSession()).toThrow('already starting');
    } finally {
      releaseSessionStart(first);
    }

    releaseSessionStart(beginSessionStart());
  });

  it('refuses a start while a live session is open, and allows one after that session ends', async () => {
    const session = await DebugSession.open(spec);
    activate(session);

    expect(() => beginSessionStart()).toThrow('still active');

    session.handleEvent({ event: 'terminated', body: {} });
    releaseSessionStart(beginSessionStart());
  });

  it('setActiveSession consumes the reservation, so a live session blocks the next start', async () => {
    const reservation = beginSessionStart();
    const session = await DebugSession.open(spec);
    setActiveSession(reservation, session);

    expect(() => beginSessionStart()).toThrow('still active');

    session.handleEvent({ event: 'terminated', body: {} });
    releaseSessionStart(beginSessionStart());
  });

  it('a session whose reservation was released is closed, and does not become current', async () => {
    const reservation = beginSessionStart();
    releaseSessionStart(reservation);
    const session = await DebugSession.open(spec);

    expect(() => setActiveSession(reservation, session)).toThrow('no longer reserved');

    expect(currentSession()).toBeNull();
    expect(session.isLive).toBe(false);
    await vi.waitFor(() => expect(session.client.isClosed).toBe(true));
  });

  it('a stale release does not free a newer reservation', () => {
    const first = beginSessionStart();
    releaseSessionStart(first);
    const second = beginSessionStart();

    releaseSessionStart(first);

    expect(() => beginSessionStart()).toThrow('already starting');
    releaseSessionStart(second);
  });

  it('a refused second begin leaves the first reservation in place, and it still activates', async () => {
    const first = beginSessionStart();
    expect(() => beginSessionStart()).toThrow('already starting');

    const session = await DebugSession.open(spec);
    setActiveSession(first, session);

    expect(currentSession()).toBe(session);
    expect(session.isLive).toBe(true);
  });

  it('shutdown does not wait for a start that is still opening, and closes the session that start opens', async () => {
    const reservation = beginSessionStart();
    await shutdownDebugSessions();

    const session = await DebugSession.open(spec);
    expect(() => setActiveSession(reservation, session)).toThrow('no longer reserved');

    expect(currentSession()).toBeNull();
    expect(session.isLive).toBe(false);
    await vi.waitFor(() => expect(session.client.isClosed).toBe(true));
  });

  it('after a shutdown during a start, a new start works, and the stale start cannot replace it', async () => {
    const stale = beginSessionStart();
    await shutdownDebugSessions();

    const current = await DebugSession.open(spec);
    setActiveSession(beginSessionStart(), current);

    const late = await DebugSession.open(spec);
    expect(() => setActiveSession(stale, late)).toThrow('no longer reserved');

    expect(currentSession()).toBe(current);
    expect(current.isLive).toBe(true);
    await vi.waitFor(() => expect(late.client.isClosed).toBe(true));
  });

  it('refuses a start while a shutdown is in progress', async () => {
    const session = await DebugSession.open(spec);
    activate(session);

    const shutdown = shutdownDebugSessions();
    expect(() => beginSessionStart()).toThrow('shutting down');
    await shutdown;
  });

  it('endSession closes a session that is not the current one, and leaves the current one', async () => {
    const current = await DebugSession.open(spec);
    const other = await DebugSession.open(spec);
    activate(current);

    await endSession(other);

    expect(other.isLive).toBe(false);
    expect(currentSession()).toBe(current);
    expect(current.isLive).toBe(true);
  });

  it.each([
    ['launched', true],
    ['attached', false],
  ] as const)('dispose asks a %s session to disconnect with terminateDebuggee %s, then closes the client', async (mode, terminate) => {
    const session = await DebugSession.open(spec);
    session.mode = mode;
    const request = vi.spyOn(session.client, 'request');

    await session.dispose();

    expect(request).toHaveBeenCalledWith('disconnect', { terminateDebuggee: terminate }, expect.any(Number));
    await expect(request.mock.results[0]?.value).resolves.toEqual({});
    expect(session.client.isClosed).toBe(true);
  });

  it('closes the adapter process when the host process exits, for a server with no shutdown hook', async () => {
    // --keep-alive: the adapter ignores the end of its stdin, so only the kill in dispose can end it.
    const pidFile = join(work, 'exit-hook.pid');
    const keepAlive: DapSpawnSpec = { ...spec, args: [...spec.args, '--keep-alive'] };
    const before = new Set(process.listeners('exit'));
    process.env.FAKE_DAP_PID_FILE = pidFile;
    const session = await DebugSession.open(keepAlive).finally(() => {
      delete process.env.FAKE_DAP_PID_FILE;
    });
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true));
    const pid = Number(readFileSync(pidFile, 'utf8'));
    expect(processAlive(pid)).toBe(true);

    const added = process.listeners('exit').filter((listener) => !before.has(listener));
    expect(added).toHaveLength(1);
    (added[0] as (code: number) => void)(0);

    await vi.waitFor(() => expect(processAlive(pid)).toBe(false));
    expect(session.client.isClosed).toBe(true);
  });

  it('shutdown closes the adapter of the live session', async () => {
    const session = await DebugSession.open(spec);
    activate(session);

    await shutdownDebugSessions();

    expect(currentSession()).toBeNull();
    expect(session.isLive).toBe(false);
    expect(session.client.isClosed).toBe(true);
  });
});
