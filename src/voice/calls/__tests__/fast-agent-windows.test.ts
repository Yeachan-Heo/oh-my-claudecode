import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { EventEmitter } from 'events';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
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

/** An npm install of claude on Windows: claude.cmd names the package script, and the package names it as its bin. */
function installNpmClaude(bin: string): void {
  const pkg = join(bin, 'node_modules', 'claude-code');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'claude-code', bin: { claude: 'cli.js' } }));
  writeFileSync(join(pkg, 'cli.js'), '');
  writeFileSync(join(bin, 'claude.cmd'), '@ECHO off\r\n"%~dp0\\node_modules\\claude-code\\cli.js" %*\r\n');
}

describe('startFastAgent on a faked win32 platform', () => {
  const saved: Record<string, string | undefined> = {};
  let root: string;
  let bin: string;
  let originalPlatform: PropertyDescriptor | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-fast-win-'));
    bin = join(root, 'bin');
    installNpmClaude(bin);
    for (const key of ['HOME', 'TMPDIR', 'PATH']) saved[key] = process.env[key];
    process.env.HOME = join(root, 'home');
    process.env.TMPDIR = root;
    process.env.PATH = bin;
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

  it('starts claude through node and the script it names, with no cmd.exe and the rules in argv', async () => {
    const seen: { file?: string; args?: string[]; verbatim?: boolean; child?: ChildProcessWithoutNullStreams } = {};
    vi.mocked(spawn).mockImplementation(((file: string, args: string[], options: { windowsVerbatimArguments?: boolean }) => {
      seen.file = file;
      seen.args = args;
      seen.verbatim = options.windowsVerbatimArguments;
      seen.child = spawnedChild();
      return seen.child;
    }) as unknown as typeof spawn);

    const agent = await startFastAgent({ task: 'Umów wizytę u dentysty', policy: 'safe-read-only', model: 'haiku' });
    agent.close();

    expect(seen.file).toBe(process.execPath);
    expect(seen.verbatim).toBe(false);
    expect(seen.args?.[0]).toBe(join(bin, 'node_modules', 'claude-code', 'cli.js'));
    const flag = seen.args?.indexOf('--system-prompt') ?? -1;
    expect(flag).toBeGreaterThan(0);
    expect(seen.args?.[flag + 1]).toContain('You speak for the owner on a phone call.');
    expect(seen.args).toEqual(expect.arrayContaining(['-p', '--input-format', 'stream-json', '--output-format', 'stream-json']));
    expect(seen.args).not.toContain('--system-prompt-file');
    expect(seen.args?.join(' ')).not.toContain('Umów wizytę u dentysty');
  });

  it('close() stops claude itself: the process that was started gets the SIGTERM', async () => {
    const seen: { child?: ChildProcessWithoutNullStreams } = {};
    vi.mocked(spawn).mockImplementation((() => {
      seen.child = spawnedChild();
      return seen.child;
    }) as unknown as typeof spawn);

    const agent = await startFastAgent({ task: 'Umów wizytę', policy: 'safe-read-only', model: 'haiku' });
    agent.close();

    expect(vi.mocked(spawn).mock.calls[0][0]).toBe(process.execPath);
    expect(seen.child?.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('rejects with ENOENT, before a call is placed, when claude is not on the PATH', async () => {
    const empty = join(root, 'empty');
    mkdirSync(empty);
    process.env.PATH = empty;

    await expect(startFastAgent({ task: 'Umów wizytę', policy: 'safe-read-only', model: 'haiku' })).rejects.toMatchObject({
      code: 'ENOENT',
      syscall: 'spawn claude',
    });
    expect(spawn).not.toHaveBeenCalled();
    expect(readdirSync(root).filter((name) => name.startsWith('omc-fast-claude-'))).toEqual([]);
  });
});
