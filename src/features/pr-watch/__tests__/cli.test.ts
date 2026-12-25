import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../daemon.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../daemon.js')>()),
  prWatchDaemonStatus: vi.fn(() => ({ running: false })),
  startPrWatchDaemon: vi.fn(() => ({ success: true, message: 'pr-watch daemon started (pid 4242)', pid: 4242 })),
  stopPrWatchDaemon: vi.fn(() => ({ success: false, message: 'pr-watch daemon is not running' })),
}));

import { prWatchCommand } from '../../../cli/commands/pr-watch.js';
import { prWatchDaemonStatus, startPrWatchDaemon, stopPrWatchDaemon } from '../daemon.js';
import { listRecords, prWatchRoot } from '../store.js';

const URL_12 = 'https://github.com/acme/app/pull/12';
const OFF = 'OMC_PR_WATCH=1';

describe('omc pr-watch command', () => {
  let state: string;
  let logs: string[];
  let errors: string[];
  const spies: Array<{ mockRestore(): void }> = [];
  const saved = { OMC_HOME: process.env.OMC_HOME, OMC_PR_WATCH: process.env.OMC_PR_WATCH };

  beforeEach(() => {
    state = mkdtempSync(join(tmpdir(), 'pr-watch-cli-'));
    process.env.OMC_HOME = state;
    delete process.env.OMC_PR_WATCH;
    logs = [];
    errors = [];
    spies.push(vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logs.push(args.join(' ')); }));
    spies.push(vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.join(' ')); }));
    vi.mocked(startPrWatchDaemon).mockReset().mockReturnValue({ success: true, message: 'pr-watch daemon started (pid 4242)', pid: 4242 });
    vi.mocked(prWatchDaemonStatus).mockReset().mockReturnValue({ running: false });
    vi.mocked(stopPrWatchDaemon).mockReset().mockReturnValue({ success: false, message: 'pr-watch daemon is not running' });
  });

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
    process.exitCode = undefined;
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(state, { recursive: true, force: true });
  });

  it('refuses add and daemon start while OMC_PR_WATCH is not 1, and writes nothing', async () => {
    await prWatchCommand().parseAsync(['add', URL_12], { from: 'user' });
    await prWatchCommand().parseAsync(['daemon', 'start'], { from: 'user' });
    expect(errors.filter((line) => line.includes(OFF))).toHaveLength(2);
    expect(process.exitCode).toBe(1);
    expect(startPrWatchDaemon).not.toHaveBeenCalled();
    expect(listRecords(prWatchRoot())).toEqual([]);
  });

  it('add with the switch records the watch and starts the daemon when none runs', async () => {
    process.env.OMC_PR_WATCH = '1';
    await prWatchCommand().parseAsync(['add', URL_12, '--session', 's1'], { from: 'user' });
    expect(logs).toContain(`watching ${URL_12}`);
    expect(logs).toContain('pr-watch daemon started (pid 4242); it was not running, so add started it');
    expect(startPrWatchDaemon).toHaveBeenCalledWith(prWatchRoot(), expect.any(Object));
    expect(listRecords(prWatchRoot())[0]?.binding.sessionId).toBe('s1');
    expect(process.exitCode).toBeUndefined();
  });

  it('add does not start a second daemon while one runs', async () => {
    process.env.OMC_PR_WATCH = '1';
    vi.mocked(prWatchDaemonStatus).mockReturnValueOnce({ running: true, pid: 77 });
    await prWatchCommand().parseAsync(['add', URL_12], { from: 'user' });
    expect(logs).toEqual([`watching ${URL_12}`]);
    expect(startPrWatchDaemon).not.toHaveBeenCalled();
  });

  it('add reports a daemon that did not start and exits 1', async () => {
    process.env.OMC_PR_WATCH = '1';
    vi.mocked(startPrWatchDaemon).mockReturnValueOnce({ success: false, message: 'boom' });
    await prWatchCommand().parseAsync(['add', URL_12], { from: 'user' });
    expect(errors).toEqual(['pr-watch daemon is not running and did not start: boom']);
    expect(process.exitCode).toBe(1);
  });

  it('list and rm work without the switch', async () => {
    process.env.OMC_PR_WATCH = '1';
    await prWatchCommand().parseAsync(['add', URL_12], { from: 'user' });
    delete process.env.OMC_PR_WATCH;
    logs.length = 0;
    await prWatchCommand().parseAsync(['list'], { from: 'user' });
    expect(JSON.parse(logs[0])).toEqual([expect.objectContaining({ url: URL_12, pending: 0 })]);
    logs.length = 0;
    await prWatchCommand().parseAsync(['rm', URL_12], { from: 'user' });
    expect(logs).toEqual([`stopped watching ${URL_12}`]);
    expect(listRecords(prWatchRoot())).toEqual([]);
    expect(errors).toEqual([]);
    expect(process.exitCode).toBeUndefined();
  });

  it('daemon status and stop run without the switch', async () => {
    vi.mocked(prWatchDaemonStatus).mockReturnValueOnce({ running: true, pid: 77 });
    await prWatchCommand().parseAsync(['daemon', 'status'], { from: 'user' });
    expect(logs).toEqual(['pr-watch daemon running (pid 77)']);
    vi.mocked(stopPrWatchDaemon).mockReturnValueOnce({ success: true, message: 'pr-watch daemon stopped (pid 77)', pid: 77 });
    await prWatchCommand().parseAsync(['daemon', 'stop'], { from: 'user' });
    expect(logs).toContain('pr-watch daemon stopped (pid 77)');
    expect(errors).toEqual([]);
    expect(process.exitCode).toBeUndefined();
  });
});
