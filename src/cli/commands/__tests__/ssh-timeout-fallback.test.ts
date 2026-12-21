/**
 * `omc ssh add --trust-host`: forced timeout cleanup when a probe pipe is held open after the direct child exits.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { existsSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { sshCommand } from '../ssh.js';

class FakeChild extends EventEmitter {
  pid: number | undefined;
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  kills: Array<NodeJS.Signals | number | undefined> = [];

  kill(signal?: NodeJS.Signals | number): boolean {
    this.kills.push(signal);
    return true;
  }
}

const spawnMock = vi.hoisted(() => ({
  child: null as FakeChild | null,
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawn: () => {
      const child = new FakeChild();
      spawnMock.child = child;
      return child;
    },
  };
});

let root: string;
let savedCwd: string;
let savedEnv: Record<string, string | undefined>;
let errors: string[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-ssh-fallback-'));
  savedCwd = process.cwd();
  savedEnv = { HOME: process.env.HOME, OMC_HOME: process.env.OMC_HOME };
  process.env.HOME = join(root, 'home');
  process.env.OMC_HOME = join(root, 'omc-home');
  process.chdir(root);
  errors = [];
  process.exitCode = undefined;
  spawnMock.child = null;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(' '));
  });
});

afterEach(() => {
  process.chdir(savedCwd);
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  process.exitCode = undefined;
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('omc ssh add --trust-host timeout fallback', () => {
  it('settles through forced stream cleanup when capture pipes stay open', async () => {
    const confirm = vi.fn(async () => true);
    const started = Date.now();
    await sshCommand({ confirm, commandTimeoutMs: 20 }).parseAsync(
      ['add', 'prod', 'example.com', '--trust-host'],
      { from: 'user' },
    );
    const child = spawnMock.child;
    expect(child).not.toBeNull();
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('ssh-keyscan failed');
    expect(errors.join('\n')).toContain('timed out after 20ms');
    expect(confirm).not.toHaveBeenCalled();
    expect(existsSync(join(root, 'home', '.ssh', 'known_hosts'))).toBe(false);
    expect(existsSync(join(root, 'omc-home', 'ssh-hosts.json'))).toBe(false);
    expect(child?.kills).toContain('SIGTERM');
    expect(child?.kills).toContain('SIGKILL');
    expect(child?.stdin.destroyed).toBe(true);
    expect(child?.stdout.destroyed).toBe(true);
    expect(child?.stderr.destroyed).toBe(true);
    expect(Date.now() - started).toBeLessThan(1500);
  });
});
