import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eventWatchDaemonFile } from '../../features/event-watch/paths.js';
import { runEventWatch, type EventWatchOptions } from '../commands/event-watch.js';

let root: string;
let repo: string;
let previous: Record<string, string | undefined>;

function baseOptions(overrides: Partial<EventWatchOptions> = {}): EventWatchOptions {
  return {
    git: [repo],
    interval: '15',
    staleMin: '10',
    ghStatus: false,
    foreground: false,
    ...overrides,
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-event-watch-cli-'));
  repo = join(root, 'repo');
  mkdirSync(repo);
  previous = {
    OMC_HOME: process.env.OMC_HOME,
    OMC_EVENT_WATCH: process.env.OMC_EVENT_WATCH,
  };
  process.env.OMC_HOME = join(root, 'omc-home');
  delete process.env.OMC_EVENT_WATCH;
});

afterEach(() => {
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe('omc event-watch command', () => {
  it('exits with code 1 and starts no child process when OMC_EVENT_WATCH is not 1', async () => {
    const spawnFn = vi.fn(() => process.pid);
    const code = await runEventWatch('start', baseOptions(), { spawn: spawnFn });
    expect(code).toBe(1);
    expect(spawnFn).not.toHaveBeenCalled();
    expect(existsSync(eventWatchDaemonFile())).toBe(false);
  });

  it('rejects a --gh value that is not owner/repo', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    const code = await runEventWatch('status', baseOptions({ gh: 'not a slug' }));
    expect(code).toBe(1);
  });

  it('starts once: a second start reports the running daemon and spawns nothing', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    const spawnFn = vi.fn(() => process.pid);
    expect(await runEventWatch('start', baseOptions(), { spawn: spawnFn })).toBe(0);
    expect(await runEventWatch('start', baseOptions(), { spawn: spawnFn })).toBe(0);
    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFileSync(eventWatchDaemonFile(), 'utf8')).pid).toBe(process.pid);
    rmSync(eventWatchDaemonFile(), { force: true });
  });

  it('stop sends SIGTERM to the recorded daemon and removes its record', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    const child = spawn('sleep', ['30'], { stdio: 'ignore' });
    try {
      expect(await runEventWatch('start', baseOptions(), { spawn: () => child.pid as number })).toBe(0);
      const exited = once(child, 'exit');
      expect(await runEventWatch('stop', baseOptions())).toBe(0);
      await exited;
      expect(existsSync(eventWatchDaemonFile())).toBe(false);
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('status exits 0 when no daemon has been started', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    expect(await runEventWatch('status', baseOptions())).toBe(0);
  });
});
