import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { EventEmitter } from 'events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { PassThrough } from 'stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startFastAgent } from '../fast-agent.js';

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawn: vi.fn(),
}));

/** A child whose streams are real and whose process is never started. It reports its spawn on the next tick. */
function spawnedChild(): ChildProcessWithoutNullStreams {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
  });
  setImmediate(() => child.emit('spawn'));
  return child as unknown as ChildProcessWithoutNullStreams;
}

describe('startFastAgent on a faked win32 platform', () => {
  const saved: Record<string, string | undefined> = {};
  let root: string;
  let originalPlatform: PropertyDescriptor | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-fast-win-'));
    for (const key of ['HOME', 'TMPDIR']) saved[key] = process.env[key];
    process.env.HOME = join(root, 'home');
    process.env.TMPDIR = root;
    originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' });
  });

  afterEach(() => {
    if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    vi.mocked(spawn).mockReset();
    rmSync(root, { recursive: true, force: true });
  });

  it('starts claude through cmd.exe, with the system prompt in a file that is removed when the process has exited', async () => {
    // Read while the process would be running: the prompt file must already be there.
    const seen: {
      command?: string;
      args?: string[];
      promptFile?: string;
      promptText?: string;
      child?: ChildProcessWithoutNullStreams;
    } = {};
    vi.mocked(spawn).mockImplementation(((command: string, args: string[]) => {
      seen.command = command;
      seen.args = args;
      seen.promptFile = /--system-prompt-file (\S+)/.exec(args[3] ?? '')?.[1];
      if (seen.promptFile !== undefined) seen.promptText = readFileSync(seen.promptFile, 'utf8');
      seen.child = spawnedChild();
      return seen.child;
    }) as unknown as typeof spawn);

    const agent = await startFastAgent({ task: 'Umów wizytę u dentysty', policy: 'safe-read-only', model: 'haiku' });

    expect(seen.command).toBe('cmd.exe');
    expect(seen.args?.slice(0, 3)).toEqual(['/d', '/s', '/c']);
    expect(seen.args?.[3]).toContain('--system-prompt-file');
    expect(seen.args?.join(' ')).not.toContain('You speak for the owner on a phone call.');
    expect(seen.promptText).toContain('You speak for the owner on a phone call.');
    expect(dirname(seen.promptFile ?? '').startsWith(root)).toBe(true);

    agent.close();
    seen.child?.emit('close', null, 'SIGTERM');
    expect(existsSync(seen.promptFile ?? '')).toBe(false);
  });
});
