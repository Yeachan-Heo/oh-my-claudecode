/**
 * `omc ssh add --trust-host`: forced timeout cleanup, stdin errors, and signal cancellation for probe processes.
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
  onSpawn: null as ((child: FakeChild) => void) | null,
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawn: () => {
      const child = new FakeChild();
      spawnMock.child = child;
      spawnMock.onSpawn?.(child);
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
  spawnMock.onSpawn = null;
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

async function waitForNewListener(signal: NodeJS.Signals, existing: readonly unknown[]): Promise<() => void> {
  const deadline = Date.now() + 1000;
  do {
    const added = process.listeners(signal).find((listener) => !existing.includes(listener));
    if (added) return added as () => void;
    await new Promise((resolveWait) => setTimeout(resolveWait, 5));
  } while (Date.now() < deadline);
  throw new Error(`no ${signal} listener was installed`);
}

describe.skipIf(process.platform === 'win32')('omc ssh add --trust-host timeout fallback', () => {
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

  it.each(['SIGINT', 'SIGTERM'] as const)(
    'forwards %s, cleans up handlers, and re-raises after bounded group kill',
    async (signal) => {
      const beforeSigint = [...process.listeners('SIGINT')];
      const beforeSigterm = [...process.listeners('SIGTERM')];
      const events: string[] = [];
      spawnMock.onSpawn = (child) => {
        child.kill = (killSignal?: NodeJS.Signals | number): boolean => {
          events.push(`child:${String(killSignal)}`);
          return true;
        };
      };
      vi.spyOn(process, 'kill').mockImplementation(((_pid: number, killSignal?: string | number) => {
        events.push(`self:${String(killSignal)}`);
        return true;
      }) as typeof process.kill);
      const confirm = vi.fn(async () => true);
      const pending = sshCommand({ confirm, commandTimeoutMs: 5000 }).parseAsync(
        ['add', 'prod', 'example.com', '--trust-host'],
        { from: 'user' },
      );
      const handler = await waitForNewListener(signal, signal === 'SIGINT' ? beforeSigint : beforeSigterm);
      handler();
      await pending;
      const child = spawnMock.child;
      expect(process.exitCode).toBe(1);
      expect(errors.join('\n')).toContain('ssh-keyscan failed');
      expect(errors.join('\n')).toContain(`cancelled by ${signal}`);
      expect(confirm).not.toHaveBeenCalled();
      expect(existsSync(join(root, 'home', '.ssh', 'known_hosts'))).toBe(false);
      expect(existsSync(join(root, 'omc-home', 'ssh-hosts.json'))).toBe(false);
      expect(events[0]).toBe(`child:${signal}`);
      expect(events).toContain('child:SIGKILL');
      expect(events.at(-1)).toBe(`self:${signal}`);
      expect(child?.stdin.destroyed).toBe(true);
      expect(child?.stdout.destroyed).toBe(true);
      expect(child?.stderr.destroyed).toBe(true);
      expect(process.listeners('SIGINT')).toEqual(beforeSigint);
      expect(process.listeners('SIGTERM')).toEqual(beforeSigterm);
    },
  );

  it('waits for group SIGKILL before re-raising when the wrapper closes immediately on signal', async () => {
    const beforeSigint = [...process.listeners('SIGINT')];
    const beforeSigterm = [...process.listeners('SIGTERM')];
    const events: string[] = [];
    spawnMock.onSpawn = (child) => {
      child.kill = (killSignal?: NodeJS.Signals | number): boolean => {
        events.push(`child:${String(killSignal)}`);
        if (killSignal === 'SIGINT') queueMicrotask(() => child.emit('close', 0, null));
        return true;
      };
    };
    vi.spyOn(process, 'kill').mockImplementation(((_pid: number, killSignal?: string | number) => {
      events.push(`self:${String(killSignal)}`);
      return true;
    }) as typeof process.kill);
    const confirm = vi.fn(async () => true);
    const pending = sshCommand({ confirm, commandTimeoutMs: 5000 }).parseAsync(
      ['add', 'prod', 'example.com', '--trust-host'],
      { from: 'user' },
    );
    const handler = await waitForNewListener('SIGINT', beforeSigint);
    handler();
    await pending;
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('cancelled by SIGINT');
    expect(confirm).not.toHaveBeenCalled();
    expect(existsSync(join(root, 'home', '.ssh', 'known_hosts'))).toBe(false);
    expect(existsSync(join(root, 'omc-home', 'ssh-hosts.json'))).toBe(false);
    expect(events).toEqual(['child:SIGINT']);
    expect(process.listeners('SIGINT')).toEqual(beforeSigint);
    expect(process.listeners('SIGTERM')).toEqual(beforeSigterm);
    const deadline = Date.now() + 1000;
    while (!events.includes('self:SIGINT') && Date.now() < deadline) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 10));
    }
    expect(events).toEqual(['child:SIGINT', 'child:SIGKILL', 'self:SIGINT']);
  });

  it.each([
    [1, 'ssh-keyscan failed'],
    [0, 'ssh-keyscan returned no ed25519, ecdsa or rsa host key'],
  ])('ignores a stdin EPIPE and uses the exit status %i', async (code, expected) => {
    spawnMock.onSpawn = (child) => {
      queueMicrotask(() => {
        const error = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
        child.stdin.emit('error', error);
        child.emit('close', code, null);
      });
    };
    const confirm = vi.fn(async () => true);
    await sshCommand({ confirm, commandTimeoutMs: 1000 }).parseAsync(
      ['add', 'prod', 'example.com', '--trust-host'],
      { from: 'user' },
    );
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain(expected);
    expect(confirm).not.toHaveBeenCalled();
    expect(existsSync(join(root, 'home', '.ssh', 'known_hosts'))).toBe(false);
    expect(existsSync(join(root, 'omc-home', 'ssh-hosts.json'))).toBe(false);
  });
});
