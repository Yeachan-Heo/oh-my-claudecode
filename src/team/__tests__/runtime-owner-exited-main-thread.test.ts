// A process whose first thread has ended looks like a zombie in /proc/<pid>/stat while its other threads still run.
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { inspectServiceOwnerGroup, terminateServiceOwnerProcessGroup } from '../runtime-owner-process-tree.js';
import {
  inspectScaleUpDescendants, RESIDENT_RUNTIME_INSTANCE_ENV_KEY, SCALE_UP_DESCENDANT_ENV_KEY,
} from '../scale-up-descendants.js';
import { currentProcessStartIdentity, currentStrictProcessStartIdentity } from '../team-owner-epoch.js';

const DEAD_OWNER_PID = 2_000_000_000;
const PROGRAM = [
  'import ctypes, os, threading, time',
  'def work():',
  "    while not os.path.exists('release'): time.sleep(0.02)",
  "    open('worked', 'w').close()",
  'threading.Thread(target=work).start()',
  "exit_thread = 60 if os.uname().machine == 'x86_64' else 93",
  'ctypes.CDLL(None).syscall(exit_thread, 0)',
].join('\n');

describe.skipIf(process.platform !== 'linux')('processes whose first thread has ended', () => {
  let root = '';
  let child: ChildProcess | undefined;

  afterEach(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit');
      child.kill('SIGKILL');
      await exit;
    }
    child = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  async function start(env: Record<string, string>): Promise<number> {
    root = mkdtempSync(join(tmpdir(), 'omc-main-thread-'));
    child = spawn('python3', ['-c', PROGRAM], { cwd: root, env: { ...process.env, ...env }, detached: true, stdio: 'ignore' });
    const pid = child.pid!;
    await expect.poll(() => readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.[0], { timeout: 10_000 }).toBe('Z');
    return pid;
  }

  it('finds and ends a hook that left the owner session', async () => {
    const instanceId = 'main-thread-hook';
    const started = currentProcessStartIdentity()!;
    const strictStarted = currentStrictProcessStartIdentity()!;
    const pid = await start({ [RESIDENT_RUNTIME_INSTANCE_ENV_KEY]: instanceId, GIT_PREFIX: '' });
    const exit = once(child!, 'exit');

    expect(inspectServiceOwnerGroup(DEAD_OWNER_PID, started, strictStarted, [root], instanceId))
      .toMatchObject({ status: 'ours-running', pids: [pid] });
    await expect(terminateServiceOwnerProcessGroup(DEAD_OWNER_PID, started, strictStarted, 5_000, [root], instanceId))
      .resolves.toBe('terminated');
    expect((await exit)[1]).toBe('SIGKILL');
    expect(existsSync(join(root, 'worked'))).toBe(false);
  }, 20_000);

  it('finds a descendant of a scaling operation', async () => {
    const marker = `main-thread-${process.pid}`;
    const started = currentProcessStartIdentity()!;
    const pid = await start({ [SCALE_UP_DESCENDANT_ENV_KEY]: marker });
    expect(inspectScaleUpDescendants(marker, started)).toEqual({ status: 'alive', pids: [pid] });
  }, 20_000);
});
