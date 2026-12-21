import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import { LSP_DAEMON_IDLE_MS, startLspDaemonServer } from '../server.js';
import { createDaemonTestHarness } from './daemon-test-helpers.js';

const harness = createDaemonTestHarness();
const { pathsIn, hoverTool, serve, connect, until } = harness;

beforeEach(() => {
  harness.setup();
});

afterEach(async () => {
  await harness.cleanup();
});

describe('LSP daemon idle shutdown', () => {
  it('the daemon exits 30 minutes after startup when no client ever attaches', async () => {
    const paths = pathsIn('idle-never-attached');
    const onExit = vi.fn();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await serve(paths, [hoverTool()], onExit);
    expect(fs.existsSync(paths.socketPath)).toBe(true);
    expect(fs.existsSync(paths.pidPath)).toBe(true);

    vi.advanceTimersByTime(LSP_DAEMON_IDLE_MS - 1);
    expect(onExit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);

    await until(() => onExit.mock.calls.length === 1);
    expect(fs.existsSync(paths.socketPath)).toBe(false);
    expect(fs.existsSync(paths.pidPath)).toBe(false);
    expect(onExit).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the daemon exits 30 minutes after the last lease closes and removes its socket', async () => {
    const paths = pathsIn('idle-exit');
    const onExit = vi.fn();
    const server = await serve(paths, [hoverTool()], onExit);
    expect(LSP_DAEMON_IDLE_MS).toBe(30 * 60 * 1000);
    const lease = await connect(paths);
    await until(() => server.leaseCount() === 1);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    lease.close();
    await until(() => server.leaseCount() === 0);

    vi.advanceTimersByTime(LSP_DAEMON_IDLE_MS - 1);
    expect(onExit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);

    await until(() => onExit.mock.calls.length === 1);
    expect(fs.existsSync(paths.socketPath)).toBe(false);
  });

  it('an idle shutdown onExit rejection logs a diagnostic and leaves no unhandled rejection', async () => {
    const paths = pathsIn('idle-exit-reject');
    const onExit = vi.fn(async () => {
      throw new Error('exit failed');
    });
    const server = await startLspDaemonServer({
      socketPath: paths.socketPath,
      pidPath: paths.pidPath,
      tools: [hoverTool()],
      onExit,
    });
    const lease = await connect(paths);
    await until(() => server.leaseCount() === 1);
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      lease.close();
      await until(() => server.leaseCount() === 0);
      vi.advanceTimersByTime(LSP_DAEMON_IDLE_MS);
      await until(() => errorLog.mock.calls.length > 0);
      for (let tick = 0; tick < 10; tick++) await new Promise<void>((resolve) => setImmediate(resolve));

      expect(fs.existsSync(paths.socketPath)).toBe(false);
      expect(fs.existsSync(paths.pidPath)).toBe(false);
      expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('LSP daemon stop failed: exit failed'));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
      errorLog.mockRestore();
    }
  });

  it('a retried close does not invoke onExit twice after an onExit rejection', async () => {
    const paths = pathsIn('close-retry-onexit-reject');
    const onExit = vi.fn(async () => {
      throw new Error('exit failed');
    });
    const server = await serve(paths, [hoverTool()], onExit);

    await expect(server.close()).rejects.toThrow('exit failed');
    expect(fs.existsSync(paths.socketPath)).toBe(false);
    expect(fs.existsSync(paths.pidPath)).toBe(false);

    await expect(server.close()).resolves.toBeUndefined();
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it('the daemon keeps running past 30 minutes while one lease is open', async () => {
    const paths = pathsIn('held');
    const onExit = vi.fn();
    // The clock is faked before the daemon starts, so its first idle timer is a fake one too. An attach that did not clear
    // that timer would fire during the advance below and stop the daemon.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const server = await serve(paths, [hoverTool()], onExit);
    await connect(paths);
    await until(() => server.leaseCount() === 1);

    vi.advanceTimersByTime(LSP_DAEMON_IDLE_MS + 60_000);
    // A stop would run after the timer callback, through socket close events: let those events run before the check.
    for (let tick = 0; tick < 50; tick++) await new Promise<void>((resolve) => setImmediate(resolve));

    expect(onExit).not.toHaveBeenCalled();
    expect(server.leaseCount()).toBe(1);
  });
});
