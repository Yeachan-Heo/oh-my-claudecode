import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { EventEmitter } from 'events';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runIsolatedClaude } from '../isolated-claude.js';

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawn: vi.fn(),
}));

/** A child that answers "answer" and exits 0 once the listeners are attached. Nothing is started. */
function answeringChild(): ChildProcessWithoutNullStreams {
  const child = Object.assign(new EventEmitter(), {
    pid: 4321,
    stdin: Object.assign(new EventEmitter(), { end: vi.fn() }),
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: vi.fn(),
  });
  setImmediate(() => {
    child.stdout.emit('data', Buffer.from('answer'));
    child.emit('close', 0, null);
  });
  return child as unknown as ChildProcessWithoutNullStreams;
}

/** A child that never ends on its own: only a kill of it would end it. */
function hangingChild(): ChildProcessWithoutNullStreams {
  return Object.assign(new EventEmitter(), {
    pid: 4322,
    stdin: Object.assign(new EventEmitter(), { end: vi.fn() }),
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: vi.fn(),
  }) as unknown as ChildProcessWithoutNullStreams;
}

/** An npm install of claude on Windows: claude.cmd names the package script, and the package names it as its bin. */
function installNpmClaude(bin: string): void {
  const pkg = join(bin, 'node_modules', 'claude-code');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'claude-code', bin: { claude: 'cli.js' } }));
  writeFileSync(join(pkg, 'cli.js'), '');
  writeFileSync(join(bin, 'claude.cmd'), '@ECHO off\r\n"%~dp0\\node_modules\\claude-code\\cli.js" %*\r\n');
}

describe('runIsolatedClaude on a faked win32 platform', () => {
  const SYSTEM_PROMPT = 'First line of the rules.\nSecond line of the rules.';
  const saved: Record<string, string | undefined> = {};
  let root: string;
  let bin: string;
  let originalPlatform: PropertyDescriptor | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-isolated-win-'));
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

  it('starts claude through node and the script it names, with no cmd.exe and the system prompt in argv', async () => {
    const launches: Array<{ file: string; args: string[]; verbatim: boolean | undefined }> = [];
    vi.mocked(spawn).mockImplementation(((file: string, args: string[], options: { windowsVerbatimArguments?: boolean }) => {
      launches.push({ file, args, verbatim: options.windowsVerbatimArguments });
      return answeringChild();
    }) as unknown as typeof spawn);

    const answer = await runIsolatedClaude({ systemPrompt: SYSTEM_PROMPT, model: 'haiku', input: 'notes please' });

    expect(answer).toBe('answer');
    expect(launches).toHaveLength(1);
    const [launch] = launches;
    expect(launch.file).toBe(process.execPath);
    expect(launch.verbatim).toBe(false);
    expect(launch.args.slice(1)).toEqual([
      '-p',
      '--model',
      'haiku',
      '--tools',
      '',
      '--disallowedTools',
      'mcp__*',
      '--strict-mcp-config',
      '--setting-sources',
      'user',
      '--max-turns',
      '3',
      '--permission-prompts',
      'none',
      '--no-session-persistence',
      '--system-prompt',
      SYSTEM_PROMPT,
    ]);
    expect(launch.args[0]).toBe(join(bin, 'node_modules', 'claude-code', 'cli.js'));
  });

  it('stops claude itself at the time limit: the child that is killed is the process that was started', async () => {
    const children: ChildProcessWithoutNullStreams[] = [];
    vi.mocked(spawn).mockImplementation((() => {
      const child = hangingChild();
      children.push(child);
      return child;
    }) as unknown as typeof spawn);

    await expect(
      runIsolatedClaude({ systemPrompt: 'system', model: 'haiku', input: 'hang', timeoutMs: 300 }),
    ).rejects.toThrow('claude run timed out after 300 ms');

    expect(vi.mocked(spawn).mock.calls[0][0]).toBe(process.execPath);
    expect(children[0].kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('rejects with ENOENT, before anything starts, when claude is not on the PATH', async () => {
    const empty = join(root, 'empty');
    mkdirSync(empty);
    process.env.PATH = empty;

    await expect(runIsolatedClaude({ systemPrompt: 'system', model: 'haiku', input: 'notes' })).rejects.toMatchObject({
      code: 'ENOENT',
      syscall: 'spawn claude',
    });
    expect(spawn).not.toHaveBeenCalled();
    expect(readdirSync(root).filter((name) => name.startsWith('omc-isolated-claude-'))).toEqual([]);
  });
});
