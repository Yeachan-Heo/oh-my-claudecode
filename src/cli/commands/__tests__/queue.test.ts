/**
 * `omc queue` (src/cli/commands/queue.ts): the exit status and signals of a wrapped command, the slot released when it ends,
 * the Windows start of a command with a space in an argument, and the status listing. The queue state lives under a temporary
 * OMC_HOME, so the tests never touch the real one.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireCheckSlot, listCheckTickets } from '../../../../scripts/lib/check-queue.mjs';
import { queueRunCommand, queueStatusCommand, runInvocation } from '../queue.js';

const KEYS = ['CI', 'OMC_HOME', 'OMC_CHECK_QUEUE', 'OMC_CHECK_QUEUE_SLOTS', 'OMC_CHECK_QUEUE_HELD'] as const;
const saved: Record<string, string | undefined> = {};
let home: string;

beforeEach(() => {
  for (const key of KEYS) saved[key] = process.env[key];
  home = mkdtempSync(join(tmpdir(), 'omc-queue-cli-'));
  // A CI variable makes every check queue call bypass, so it is removed for each case.
  delete process.env.CI;
  delete process.env.OMC_CHECK_QUEUE;
  delete process.env.OMC_CHECK_QUEUE_HELD;
  process.env.OMC_HOME = home;
  process.env.OMC_CHECK_QUEUE_SLOTS = '1';
});

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(home, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function waitFor(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('runInvocation', () => {
  it('starts a POSIX command as it is, with its arguments unchanged', () => {
    expect(runInvocation(['node', '-e', 'a b'], 'linux')).toEqual({
      file: 'node',
      args: ['-e', 'a b'],
      windowsVerbatimArguments: false,
    });
  });

  it('finds a Windows .cmd named with its extension on PATH and starts that file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-queue-path-'));
    try {
      const shim = join(dir, 'npm.cmd');
      writeFileSync(shim, '@echo off\r\n');
      const invocation = runInvocation(['npm.cmd', 'run', 'lint all'], 'win32', dir);
      expect(invocation.args.join(' ')).toContain(`"${shim}"`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('starts a Windows .cmd shim through cmd.exe, with an argument that has a space quoted', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-queue-path-'));
    try {
      writeFileSync(join(dir, 'npm.cmd'), '@echo off\r\n');
      const invocation = runInvocation(['npm', 'run', 'lint all'], 'win32', dir);
      expect(invocation.file.toLowerCase()).toMatch(/cmd(\.exe)?$/);
      expect(invocation.windowsVerbatimArguments).toBe(true);
      expect(invocation.args.join(' ')).toContain('"lint all"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('queueRunCommand', () => {
  it('returns the exit status of the command', async () => {
    expect(await queueRunCommand(['node', '-e', 'process.exit(7)'])).toBe(7);
  });

  it('passes an argument with a space to the command unchanged', async () => {
    const code = await queueRunCommand(['node', '-e', "process.exit(process.argv[1] === 'a b' ? 0 : 3)", 'a b']);
    expect(code).toBe(0);
  });

  it('releases the slot when the command fails', async () => {
    await queueRunCommand(['node', '-e', 'process.exit(7)']);
    expect(listCheckTickets().holding).toHaveLength(0);
    expect(listCheckTickets().waiting).toHaveLength(0);
  });

  it('releases the slot when the command cannot start', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await queueRunCommand(['omc-queue-no-such-command'])).toBe(1);
    expect(listCheckTickets().holding).toHaveLength(0);
  });

  it('returns 2 without a command', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await queueRunCommand([])).toBe(2);
  });

  it.skipIf(process.platform === 'win32')('forwards SIGTERM to the command and returns 143 with the slot released', async () => {
    // The command writes a file once it runs, so SIGTERM is sent only after the command has started.
    const started = join(home, 'started');
    const run = queueRunCommand([
      'node', '-e', 'require("node:fs").writeFileSync(process.argv[1], ""); setTimeout(() => {}, 60000)', started,
    ]);
    await waitFor(() => existsSync(started));
    process.emit('SIGTERM');
    expect(await run).toBe(143);
    expect(listCheckTickets().holding).toHaveLength(0);
  }, 20_000);
});

describe('queueStatusCommand', () => {
  it.skipIf(process.platform === 'win32')('lists the slot in use', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const slot = await acquireCheckSlot({ command: ['vitest', 'run'], cwd: process.cwd() });
    expect(slot.status).toBe('acquired');
    try {
      expect(queueStatusCommand()).toBe(0);
    } finally {
      slot.release();
    }
    expect(log.mock.calls.flat().join('\n')).toContain('Check slots: 1 of 1 in use, 0 waiting');
  });
});
