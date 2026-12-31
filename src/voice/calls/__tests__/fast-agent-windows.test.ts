import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { EventEmitter } from 'events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { PassThrough } from 'stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { killProcessTreeSync } from '../../../platform/process-utils.js';
import { startFastAgent } from '../fast-agent.js';

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawn: vi.fn(),
}));

vi.mock('../../../platform/process-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../platform/process-utils.js')>()),
  killProcessTreeSync: vi.fn(() => true),
}));

/** A child whose streams are real and whose process is never started. It reports its spawn on the next tick. */
function spawnedChild(): ChildProcessWithoutNullStreams {
  const child = Object.assign(new EventEmitter(), {
    pid: 4400,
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

/** An npm install whose package bin is a native program: claude.cmd names node.exe first, as npm writes it, then bin\claude.exe. */
function installNpmNativeClaude(bin: string): void {
  const exe = join(bin, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
  mkdirSync(dirname(exe), { recursive: true });
  writeFileSync(exe, '');
  writeFileSync(
    join(bin, 'claude.cmd'),
    [
      '@ECHO off',
      'IF EXIST "%~dp0\\node.exe" (',
      '  SET "_prog=%~dp0\\node.exe"',
      ') ELSE (',
      '  SET "_prog=node"',
      ')',
      '"%~dp0\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*',
      '',
    ].join('\r\n'),
  );
}

/** A claude.cmd that names neither a script nor a program: only cmd.exe can start it. */
function installBareClaude(bin: string): void {
  writeFileSync(join(bin, 'claude.cmd'), '@ECHO off\r\necho claude wrapper %*\r\n');
}

describe('startFastAgent on a faked win32 platform', () => {
  const saved: Record<string, string | undefined> = {};
  let root: string;
  let bin: string;
  let originalPlatform: PropertyDescriptor | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-fast-win-'));
    bin = join(root, 'bin');
    mkdirSync(bin);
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
    vi.mocked(killProcessTreeSync).mockClear();
    rmSync(root, { recursive: true, force: true });
  });

  it('starts claude through node and the script it names, with no cmd.exe and the rules in argv', async () => {
    installNpmClaude(bin);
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
    installNpmClaude(bin);
    const seen: { child?: ChildProcessWithoutNullStreams } = {};
    vi.mocked(spawn).mockImplementation((() => {
      seen.child = spawnedChild();
      return seen.child;
    }) as unknown as typeof spawn);

    const agent = await startFastAgent({ task: 'Umów wizytę', policy: 'safe-read-only', model: 'haiku' });
    agent.close();

    expect(vi.mocked(spawn).mock.calls[0][0]).toBe(process.execPath);
    expect(seen.child?.kill).toHaveBeenCalledWith('SIGTERM');
    expect(killProcessTreeSync).not.toHaveBeenCalled();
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

  it('starts the claude.exe that a claude.cmd shim names as it is, with the multi-line rules with quotes in argv', async () => {
    installNpmNativeClaude(bin);
    const seen: { file?: string; args?: string[]; verbatim?: boolean } = {};
    vi.mocked(spawn).mockImplementation(((file: string, args: string[], options: { windowsVerbatimArguments?: boolean }) => {
      seen.file = file;
      seen.args = args;
      seen.verbatim = options.windowsVerbatimArguments;
      return spawnedChild();
    }) as unknown as typeof spawn);

    const agent = await startFastAgent({ task: 'Umów wizytę', policy: 'safe-read-only', model: 'haiku' });
    agent.close();

    expect(seen.file).toBe(join(bin, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'));
    expect(seen.verbatim).toBe(false);
    expect(seen.args).not.toContain('--system-prompt-file');
    const flag = seen.args?.indexOf('--system-prompt') ?? -1;
    const rules = seen.args?.[flag + 1] ?? '';
    expect(rules).toContain('\n');
    expect(rules).toContain('{"spoken":"<the line to say>"}');
  });

  it('starts a claude.cmd that names no program through cmd.exe, with the rules in a file; close() ends the tree and removes the file', async () => {
    installBareClaude(bin);
    const seen: { verbatim?: boolean; args?: string[]; promptFile?: string; rules?: string; mode?: number; child?: ChildProcessWithoutNullStreams } = {};
    vi.mocked(spawn).mockImplementation(((_file: string, args: string[], options: { windowsVerbatimArguments?: boolean }) => {
      seen.verbatim = options.windowsVerbatimArguments;
      seen.args = args;
      seen.promptFile = /"--system-prompt-file" "([^"]+)"/.exec(args.join(' '))?.[1];
      if (seen.promptFile !== undefined) {
        seen.rules = readFileSync(seen.promptFile, 'utf8');
        seen.mode = statSync(seen.promptFile).mode & 0o777;
      }
      seen.child = spawnedChild();
      return seen.child;
    }) as unknown as typeof spawn);

    const agent = await startFastAgent({ task: 'Umów wizytę', policy: 'safe-read-only', model: 'haiku' });
    agent.close();

    expect(seen.verbatim).toBe(true);
    expect(seen.args?.slice(0, 3)).toEqual(['/d', '/s', '/c']);
    expect(seen.args?.join(' ')).not.toContain('{"spoken"');
    expect(seen.rules).toContain('\n');
    expect(seen.rules).toContain('{"spoken":"<the line to say>"}');
    expect(killProcessTreeSync).toHaveBeenCalledWith(4400, 'SIGKILL');
    expect(seen.child?.kill).not.toHaveBeenCalled();
    expect(existsSync(seen.promptFile as string)).toBe(true);

    seen.child?.emit('close', null, 'SIGKILL');

    expect(existsSync(seen.promptFile as string)).toBe(false);
    expect(readdirSync(root).filter((name) => name.startsWith('omc-fast-claude-'))).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('keeps the rules file of a cmd.exe call readable by its owner only', async () => {
    installBareClaude(bin);
    let mode: number | undefined;
    vi.mocked(spawn).mockImplementation(((_file: string, args: string[]) => {
      const promptFile = /"--system-prompt-file" "([^"]+)"/.exec(args.join(' '))?.[1] as string;
      mode = statSync(promptFile).mode & 0o777;
      return spawnedChild();
    }) as unknown as typeof spawn);

    const agent = await startFastAgent({ task: 'Umów wizytę', policy: 'safe-read-only', model: 'haiku' });
    agent.close();

    expect(mode).toBe(0o600);
  });
});
