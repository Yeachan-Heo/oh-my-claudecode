import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { EventEmitter } from 'events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { killProcessTreeSync } from '../../platform/process-utils.js';
import { runIsolatedClaude } from '../isolated-claude.js';

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawn: vi.fn(),
}));

vi.mock('../../platform/process-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../platform/process-utils.js')>()),
  killProcessTreeSync: vi.fn(() => true),
}));

/** Several lines, with double quotes, a percent sign and a bang. cmd.exe reads the percent sign and the bang, so the prompt must not go through it. */
const PROMPT = 'The first line, with "quotes".\nThe second line: 100% sure, not !really.\n{"spoken":"<the line>"}';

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

/** claude.exe itself on the PATH: the native program, with no shim. */
function installNativeClaude(bin: string): void {
  writeFileSync(join(bin, 'claude.exe'), '');
}

/** A claude.cmd that names neither a script nor a program: only cmd.exe can start it. */
function installBareClaude(bin: string): void {
  writeFileSync(join(bin, 'claude.cmd'), '@ECHO off\r\necho claude wrapper %*\r\n');
}

/** The value after --system-prompt in an argv that starts claude directly (no cmd.exe). */
function argvPrompt(args: string[]): string | undefined {
  const index = args.indexOf('--system-prompt');
  return index === -1 ? undefined : args[index + 1];
}

/** The prompt file named by --system-prompt-file: in argv, or inside the one quoted command line that cmd.exe reads. */
function promptFileOf(args: string[], verbatim: boolean | undefined): string | undefined {
  if (verbatim !== true) {
    const index = args.indexOf('--system-prompt-file');
    return index === -1 ? undefined : args[index + 1];
  }
  return /"--system-prompt-file" "([^"]+)"/.exec(args.join(' '))?.[1];
}

interface SpawnSeen {
  file: string;
  args: string[];
  verbatim: boolean | undefined;
  promptFile?: string;
  promptFileText?: string;
  promptFileMode?: number;
}

/** Runs the multi-line prompt once and records how spawn was called. The prompt file is read while the run still holds it. */
async function runWithPrompt(): Promise<SpawnSeen> {
  let seen: SpawnSeen = { file: '', args: [], verbatim: undefined };
  vi.mocked(spawn).mockImplementation(((file: string, args: string[], options: { windowsVerbatimArguments?: boolean }) => {
    seen = { file, args, verbatim: options.windowsVerbatimArguments };
    const promptFile = promptFileOf(args, seen.verbatim);
    if (promptFile !== undefined) {
      seen.promptFile = promptFile;
      seen.promptFileText = readFileSync(promptFile, 'utf8');
      seen.promptFileMode = statSync(promptFile).mode & 0o777;
    }
    return answeringChild();
  }) as unknown as typeof spawn);

  const answer = await runIsolatedClaude({ systemPrompt: PROMPT, model: 'haiku', input: 'notes please' });

  expect(answer).toBe('answer');
  return seen;
}

describe('runIsolatedClaude on a faked win32 platform', () => {
  const saved: Record<string, string | undefined> = {};
  let root: string;
  let bin: string;
  let originalPlatform: PropertyDescriptor | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-isolated-win-'));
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

  it('starts claude through node and the script it names, with no cmd.exe and the system prompt in argv', async () => {
    installNpmClaude(bin);
    const launches: Array<{ file: string; args: string[]; verbatim: boolean | undefined }> = [];
    vi.mocked(spawn).mockImplementation(((file: string, args: string[], options: { windowsVerbatimArguments?: boolean }) => {
      launches.push({ file, args, verbatim: options.windowsVerbatimArguments });
      return answeringChild();
    }) as unknown as typeof spawn);

    const answer = await runIsolatedClaude({ systemPrompt: 'First line of the rules.\nSecond line of the rules.', model: 'haiku', input: 'notes please' });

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
      'First line of the rules.\nSecond line of the rules.',
    ]);
    expect(launch.args[0]).toBe(join(bin, 'node_modules', 'claude-code', 'cli.js'));
  });

  it('stops claude itself at the time limit: the child that is killed is the process that was started', async () => {
    installNpmClaude(bin);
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
    expect(killProcessTreeSync).not.toHaveBeenCalled();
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

  describe('a multi-line prompt with quotes, for each install of claude', () => {
    it('claude.exe starts as it is, with the prompt in argv', async () => {
      installNativeClaude(bin);

      const seen = await runWithPrompt();

      expect(seen.file).toBe(join(bin, 'claude.exe'));
      expect(seen.verbatim).toBe(false);
      expect(argvPrompt(seen.args)).toBe(PROMPT);
      expect(seen.args).not.toContain('--system-prompt-file');
    });

    it('claude.cmd naming cli.js starts through node, with the prompt in argv', async () => {
      installNpmClaude(bin);

      const seen = await runWithPrompt();

      expect(seen.file).toBe(process.execPath);
      expect(seen.args[0]).toBe(join(bin, 'node_modules', 'claude-code', 'cli.js'));
      expect(seen.verbatim).toBe(false);
      expect(argvPrompt(seen.args)).toBe(PROMPT);
    });

    it('claude.cmd naming bin\\claude.exe starts that program as it is, with the prompt in argv', async () => {
      installNpmNativeClaude(bin);

      const seen = await runWithPrompt();

      expect(seen.file).toBe(join(bin, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'));
      expect(seen.verbatim).toBe(false);
      expect(argvPrompt(seen.args)).toBe(PROMPT);
    });

    it('claude.cmd naming no program goes through cmd.exe, with the prompt in a file that the run removes', async () => {
      installBareClaude(bin);

      const seen = await runWithPrompt();

      expect(seen.verbatim).toBe(true);
      expect(seen.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
      expect(seen.args.join(' ')).not.toContain('The first line');
      expect(seen.promptFileText).toBe(PROMPT);
      expect(seen.promptFile).toBeDefined();
      expect(existsSync(seen.promptFile as string)).toBe(false);
    });

    it.skipIf(process.platform === 'win32')('keeps the prompt file of a cmd.exe run readable by its owner only', async () => {
      installBareClaude(bin);

      const seen = await runWithPrompt();

      expect(seen.promptFileMode).toBe(0o600);
    });
  });

  it('stops the whole tree of a claude that cmd.exe started, at the time limit', async () => {
    installBareClaude(bin);
    const children: ChildProcessWithoutNullStreams[] = [];
    vi.mocked(spawn).mockImplementation((() => {
      const child = hangingChild();
      children.push(child);
      return child;
    }) as unknown as typeof spawn);

    await expect(
      runIsolatedClaude({ systemPrompt: PROMPT, model: 'haiku', input: 'hang', timeoutMs: 300 }),
    ).rejects.toThrow('claude run timed out after 300 ms');

    expect(killProcessTreeSync).toHaveBeenCalledWith(4322, 'SIGKILL');
    expect(children[0].kill).not.toHaveBeenCalled();
  });
});
