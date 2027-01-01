/**
 * The worker permission of remote grants. The worker operations are a set of their own: task and overview gain nothing from
 * it, the bare name worker is not a request operation, and `grant --worker` prints the key line with restrict,pty.
 * Nothing reaches a real host.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'crypto';
import { spawn } from 'child_process';
import { once } from 'events';
import { mkdtempSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { remoteCommand } from '../cli/commands/remote.js';
import { remoteWorkerId } from '../team/remote-protocol.js';
import {
  GRANT_OPS,
  REMOTE_OPS,
  WORKER_OPS,
  acquireSlot,
  allowedOps,
  dropGrantOps,
  revokeGrant,
  setGrantOp,
} from '../../scripts/lib/remote-runs.mjs';

// The permission drop and the stop are spied on, so the order of the two calls is observed. Every other call runs for real.
vi.mock('../../scripts/lib/remote-runs.mjs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../scripts/lib/remote-runs.mjs')>();
  return { ...actual, dropGrantOps: vi.fn(actual.dropGrantOps), revokeGrant: vi.fn(actual.revokeGrant) };
});

let root: string;
let savedOmcHome: string | undefined;

/** Collects what the command logs with console.log while `run` executes. */
async function captureLog(run: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  });
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return lines;
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-worker-grants-')));
  savedOmcHome = process.env.OMC_HOME;
  process.env.OMC_HOME = root;
});

afterEach(() => {
  if (savedOmcHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = savedOmcHome;
  rmSync(root, { recursive: true, force: true });
});

describe('worker permission of remote grants', () => {
  it('names exactly the eight worker operations, and the bare name worker is not one of them', () => {
    expect([...WORKER_OPS].sort()).toEqual([
      'worker_get',
      'worker_prepare',
      'worker_probe',
      'worker_put',
      'worker_start',
      'worker_state',
      'worker_stop',
      'worker_sync',
    ]);
    expect(WORKER_OPS.has('worker')).toBe(false);
  });

  it('keeps worker out of the request operations, so a request named worker is not a task', () => {
    expect(REMOTE_OPS).toEqual(['task', 'overview']);
    expect(GRANT_OPS).toEqual(['task', 'overview', 'worker']);
  });

  it('gives a grant the worker permission alone, and task and overview gain nothing from it', () => {
    expect(setGrantOp('laptop', 'overview', true)).toEqual(['task', 'overview']);
    expect(setGrantOp('laptop', 'worker', true)).toEqual(['task', 'overview', 'worker']);
    expect(allowedOps('laptop')).toEqual(['task', 'overview', 'worker']);

    expect(setGrantOp('desk', 'task', true)).toEqual(['task']);
    expect(allowedOps('desk')).not.toContain('worker');
    expect(allowedOps('desk')).not.toContain('overview');
  });

  it('keeps the grants of task and overview as they were when worker is denied', () => {
    setGrantOp('laptop', 'overview', true);
    setGrantOp('laptop', 'worker', true);
    expect(setGrantOp('laptop', 'worker', false)).toEqual(['task', 'overview']);
    expect(allowedOps('laptop')).toEqual(['task', 'overview']);
  });

  it('takes the worker permission away on revoke, the same way as overview', () => {
    setGrantOp('laptop', 'overview', true);
    setGrantOp('laptop', 'worker', true);
    expect(revokeGrant('laptop')).toEqual({ stopped: 0, unstopped: [] });
    expect(dropGrantOps('laptop')).toBe(true);
    expect(allowedOps('laptop')).toEqual(['task']);
  });

  it('revoke drops the worker permission before it stops the runs', async () => {
    setGrantOp('laptop', 'overview', true);
    setGrantOp('laptop', 'worker', true);
    let opsAtStop: string[] | undefined;
    vi.mocked(revokeGrant).mockImplementationOnce((name: string) => {
      opsAtStop = allowedOps(name);
      return { stopped: 0, unstopped: [] };
    });
    await captureLog(() => remoteCommand().parseAsync(['revoke', 'laptop'], { from: 'user' }));
    expect(opsAtStop).toEqual(['task']);
    expect(allowedOps('laptop')).toEqual(['task']);
  });

  it('revoke still stops the runs when the permission drop fails, then raises the drop error', async () => {
    setGrantOp('laptop', 'worker', true);
    const order: string[] = [];
    vi.mocked(dropGrantOps).mockImplementationOnce(() => {
      order.push('drop');
      throw new Error('remote-grants.json is unreadable');
    });
    vi.mocked(revokeGrant).mockImplementationOnce(() => {
      order.push('revoke');
      return { stopped: 2, unstopped: [] };
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logged = await captureLog(() => remoteCommand().parseAsync(['revoke', 'laptop'], { from: 'user' }));
    const errorLines = errors.mock.calls.map((call) => call.map(String).join(' '));
    errors.mockRestore();
    expect(order).toEqual(['drop', 'revoke']);
    expect(logged).toEqual(['stopped 2 runs of grant laptop; remove its line from authorized_keys to stop new runs']);
    expect(errorLines).toEqual(['remote-grants.json is unreadable']);
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
  });

  it('lists a live run whose id has the shape of a worker id, and revoke sends it SIGTERM', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      const id = remoteWorkerId('alpha', 'w1', 'inst-a');
      expect(acquireSlot('laptop', { pid: child.pid, id, started: new Date().toISOString(), workspace: root })).toBeDefined();

      const listed = await captureLog(() => remoteCommand().parseAsync(['list'], { from: 'user' }));
      expect(listed.some((line) => line.startsWith(`laptop  ${id}  pid ${child.pid}  `))).toBe(true);

      const exited = once(child, 'exit');
      const revoked = await captureLog(() => remoteCommand().parseAsync(['revoke', 'laptop'], { from: 'user' }));
      expect(revoked[0]).toBe('stopped 1 run of grant laptop; remove its line from authorized_keys to stop new runs');
      await exited;
      expect(child.signalCode).toBe('SIGTERM');
    } finally {
      child.kill();
    }
  }, 60_000);

  it('allow NAME worker prints the grant with the worker permission', async () => {
    const lines = await captureLog(() => remoteCommand().parseAsync(['allow', 'laptop', 'worker'], { from: 'user' }));
    expect(lines).toContain('grant laptop now allows: task, worker');
    expect(lines.join('\n')).toContain('omc remote grant laptop --worker');
  });

  it('grant --worker prints the key line with restrict,pty, and grant alone keeps restrict', async () => {
    const withWorker = await captureLog(() => remoteCommand().parseAsync(['grant', 'laptop', '--worker'], { from: 'user' }));
    expect(withWorker).toHaveLength(1);
    expect(withWorker[0]).toMatch(/^command="node '[^']*remote-serve\.mjs' --grant laptop",restrict,pty <public key>$/);

    const plain = await captureLog(() => remoteCommand().parseAsync(['grant', 'laptop'], { from: 'user' }));
    expect(plain).toHaveLength(1);
    expect(plain[0]).toMatch(/^command="node '[^']*remote-serve\.mjs' --grant laptop",restrict <public key>$/);
  });

  it('grant --worker does not write a grant of its own', async () => {
    await captureLog(() => remoteCommand().parseAsync(['grant', 'laptop', '--worker'], { from: 'user' }));
    expect(allowedOps('laptop')).toEqual(['task']);
  });
});

describe('remoteWorkerId', () => {
  it('is the team, the worker and 16 hex digits of sha256 over the instance and the worker', () => {
    const id = remoteWorkerId('alpha', 'w1', 'inst-a');
    const digest = createHash('sha256').update('inst-a/w1').digest('hex').slice(0, 16);
    expect(id).toBe(`alpha-w1-${digest}`);
    expect(id).toMatch(/^alpha-w1-[0-9a-f]{16}$/);
  });

  it('is stable for one worker of one instance and differs for another instance', () => {
    expect(remoteWorkerId('alpha', 'w1', 'inst-a')).toBe(remoteWorkerId('alpha', 'w1', 'inst-a'));
    expect(remoteWorkerId('alpha', 'w1', 'inst-b')).not.toBe(remoteWorkerId('alpha', 'w1', 'inst-a'));
  });
});
