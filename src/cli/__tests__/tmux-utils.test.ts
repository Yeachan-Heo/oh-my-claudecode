/**
 * Tests for src/cli/tmux-utils.ts
 *
 * Covers:
 * - wrapWithLoginShell (issue #1153 — shell RC not loaded in tmux)
 * - quoteShellArg
 * - sanitizeTmuxToken
 * - createHudWatchPane login shell wrapping
 */

import { describe, expect, it, vi, afterEach } from 'vitest';
import { exec, execFile, execFileSync, spawnSync } from 'child_process';

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    execFileSync: vi.fn(),
    exec: vi.fn(),
    execFile: vi.fn(),
    spawnSync: vi.fn(),
  };
});

import {
  buildTmuxShellCommand,
  buildTmuxShellCommandWithEnv,
  createHudWatchPane,
  isClaudeAvailable,
  isNativeWindowsShell,
  killTmuxPane,
  listHudWatchPaneIdsInCurrentWindow,
  resolveLaunchPolicy,
  tmuxExec,
  tmuxEnv,
  tmuxSpawn,
  tmuxCmdAsync,
  wrapWithLoginShell,
  quoteShellArg,
  sanitizeTmuxToken,
} from '../tmux-utils.js';

const mockedExecFileSync = vi.mocked(execFileSync);
const mockedExec = vi.mocked(exec);
const mockedExecFile = vi.mocked(execFile);

function mockExecFileAsync(stdout = '', stderr = ''): void {
  type ExecFileCallback = (error: Error | null, stdout: string, stderr: string) => void;
  mockedExecFile.mockImplementation(((_command: string, _args: readonly string[], _options: unknown, callback?: ExecFileCallback) => {
    const cb = typeof _options === 'function' ? _options as ExecFileCallback : callback;
    cb?.(null, stdout, stderr);
    return {} as never;
  }) as unknown as typeof execFile);
}

function mockExecAsync(stdout = '', stderr = ''): void {
  type ExecCallback = (error: Error | null, stdout: string, stderr: string) => void;
  mockedExec.mockImplementation(((_command: string, _options: unknown, callback?: ExecCallback) => {
    const cb = typeof _options === 'function' ? _options as ExecCallback : callback;
    cb?.(null, stdout, stderr);
    return {} as never;
  }) as unknown as typeof exec);
}
const mockedSpawnSync = vi.mocked(spawnSync);
const baselinePlatform = process.platform;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  Object.defineProperty(process, 'platform', { value: baselinePlatform, configurable: true });
});

// ---------------------------------------------------------------------------
// resolveLaunchPolicy
// ---------------------------------------------------------------------------
describe('resolveLaunchPolicy', () => {
  it('forces direct mode for --print even when tmux is available', () => {
    vi.mocked(execFileSync).mockReturnValue(Buffer.from('tmux 3.4'));

    expect(resolveLaunchPolicy({}, ['--print'])).toBe('direct');
  });

  it('forces direct mode for -p even when tmux is available', () => {
    vi.mocked(execFileSync).mockReturnValue(Buffer.from('tmux 3.4'));

    expect(resolveLaunchPolicy({}, ['-p'])).toBe('direct');
  });

  it('does not treat --print-system-prompt as print mode', () => {
    vi.mocked(execFileSync).mockReturnValue(Buffer.from('tmux 3.4'));

    expect(resolveLaunchPolicy({ TMUX: '1' }, ['--print-system-prompt'])).toBe('inside-tmux');
  });

  it('returns "direct" when CMUX_SURFACE_ID is set (cmux terminal)', () => {
    mockedExecFileSync.mockReturnValue('tmux 3.6a' as any);
    expect(resolveLaunchPolicy({ CMUX_SURFACE_ID: 'C0D4B400-6C27-4957-BD01-32735B2251CD' })).toBe('direct');
  });

  it('keeps inside-tmux authoritative even when tmux availability probing fails', () => {
    mockedExecFileSync.mockImplementation(() => {
      throw new Error('tmux not found');
    });
    expect(resolveLaunchPolicy({ TMUX: '/tmp/tmux-501/default,1234,0' })).toBe('inside-tmux');
  });

  it('prefers inside-tmux over cmux when both TMUX and CMUX_SURFACE_ID are set', () => {
    mockedExecFileSync.mockReturnValue('tmux 3.6a' as any);
    expect(resolveLaunchPolicy({
      TMUX: '/tmp/tmux-501/default,1234,0',
      CMUX_SURFACE_ID: 'some-id',
    })).toBe('inside-tmux');
  });

  it('returns "outside-tmux" when tmux is available but no TMUX or CMUX env', () => {
    mockedExecFileSync.mockReturnValue('tmux 3.6a' as any);
    expect(resolveLaunchPolicy({})).toBe('outside-tmux');
  });

  it('returns "direct" when tmux is not available', () => {
    mockedExecFileSync.mockImplementation(() => {
      throw new Error('tmux not found');
    });
    expect(resolveLaunchPolicy({})).toBe('direct');
  });

  it('returns "outside-tmux" with requireTmux=true even when CMUX_SURFACE_ID is set', () => {
    mockedExecFileSync.mockReturnValue('tmux 3.6a' as any);
    expect(resolveLaunchPolicy(
      { CMUX_SURFACE_ID: 'some-id' },
      [],
      { requireTmux: true },
    )).toBe('outside-tmux');
  });

  it('returns "direct" with requireTmux=true when tmux is not available', () => {
    mockedExecFileSync.mockImplementation(() => {
      throw new Error('tmux not found');
    });
    expect(resolveLaunchPolicy({}, [], { requireTmux: true })).toBe('direct');
  });

  it('still respects --print over requireTmux=true', () => {
    mockedExecFileSync.mockReturnValue('tmux 3.6a' as any);
    expect(resolveLaunchPolicy(
      { CMUX_SURFACE_ID: 'some-id' },
      ['--print'],
      { requireTmux: true },
    )).toBe('direct');
  });

  it('still respects TMUX env (inside-tmux) over requireTmux=true', () => {
    expect(resolveLaunchPolicy(
      { TMUX: '/tmp/tmux-0/default,1,0', CMUX_SURFACE_ID: 'some-id' },
      [],
      { requireTmux: true },
    )).toBe('inside-tmux');
  });

  it('detects tmux.cmd via COMSPEC on win32', () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    vi.stubEnv('COMSPEC', 'C:\\Windows\\System32\\cmd.exe');
    mockedSpawnSync
      .mockReturnValueOnce({
        status: 0,
        stdout: 'C:\\Program Files\\psmux\\tmux.cmd\r\n',
        stderr: '',
        pid: 0,
        output: [],
        signal: null,
      } as ReturnType<typeof spawnSync>)
      .mockReturnValueOnce({
        status: 0,
        stdout: '',
        stderr: '',
        pid: 0,
        output: [],
        signal: null,
      } as ReturnType<typeof spawnSync>);

    expect(resolveLaunchPolicy({})).toBe('outside-tmux');
    expect(mockedSpawnSync).toHaveBeenNthCalledWith(1, 'where', ['tmux'], { timeout: 5000, encoding: 'utf8' });
    expect(mockedSpawnSync).toHaveBeenNthCalledWith(
      2,
      'C:\\Windows\\System32\\cmd.exe',
      ['/d', '/s', '/c', '"C:\\Program Files\\psmux\\tmux.cmd" -V'],
      { timeout: 5000 }
    );

    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  });
});

describe('isClaudeAvailable', () => {
  it('probes claude via COMSPEC with verbatim args on win32 so npm .cmd wrappers resolve (#4154)', () => {
    const originalPlatform = process.platform;
    const originalComspec = process.env.COMSPEC;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    process.env.COMSPEC = 'C:\\Windows\\System32\\cmd.exe';
    try {
      mockedSpawnSync.mockClear();
      mockedExecFileSync.mockClear();
      mockedSpawnSync.mockReturnValueOnce({ status: 0 } as ReturnType<typeof spawnSync>);

      expect(isClaudeAvailable()).toBe(true);
      expect(mockedExecFileSync).not.toHaveBeenCalled();
      expect(mockedSpawnSync).toHaveBeenCalledWith(
        'C:\\Windows\\System32\\cmd.exe',
        ['/d', '/s', '/c', 'claude --version'],
        { stdio: 'ignore', windowsVerbatimArguments: true },
      );

      mockedSpawnSync.mockReturnValueOnce({ status: 9009 } as ReturnType<typeof spawnSync>);
      expect(isClaudeAvailable()).toBe(false);
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
      if (originalComspec === undefined) delete process.env.COMSPEC;
      else process.env.COMSPEC = originalComspec;
    }
  });
});

// ---------------------------------------------------------------------------
// tmuxEnv — psmux detached-session env stripping (issue #3265)
// ---------------------------------------------------------------------------
describe('tmuxEnv', () => {
  it('strips PSMUX_SESSION so psmux does not block detached new-session -d', () => {
    vi.stubEnv('TMUX', '/tmp/tmux-0/default,1,0');
    vi.stubEnv('PSMUX_SESSION', 'psmux-session-1');

    const env = tmuxEnv();

    expect(env.TMUX).toBeUndefined();
    expect(env.PSMUX_SESSION).toBeUndefined();
  });

  it('preserves unrelated env vars', () => {
    vi.stubEnv('PSMUX_SESSION', 'psmux-session-1');
    vi.stubEnv('CLAUDE_CONFIG_DIR', '/tmp/cfg');

    const env = tmuxEnv();

    expect(env.CLAUDE_CONFIG_DIR).toBe('/tmp/cfg');
    expect(env.PSMUX_SESSION).toBeUndefined();
  });

  it('passes a PSMUX_SESSION-free env to execFile for detached creation (stripTmux: true)', () => {
    vi.stubEnv('PSMUX_SESSION', 'psmux-session-1');
    mockedExecFileSync.mockClear();
    mockedExecFileSync.mockReturnValue('' as any);

    tmuxExec(['new-session', '-d', '-s', 'omc-detached'], { stripTmux: true });

    const lastCall = mockedExecFileSync.mock.calls.at(-1);
    expect(lastCall).toBeDefined();
    const passedEnv = (lastCall![2] as { env?: NodeJS.ProcessEnv }).env;
    expect(passedEnv?.PSMUX_SESSION).toBeUndefined();
  });

  it('leaves PSMUX_SESSION intact when stripTmux is not set (in-session split path)', () => {
    vi.stubEnv('PSMUX_SESSION', 'psmux-session-1');
    mockedExecFileSync.mockClear();
    mockedExecFileSync.mockReturnValue('' as any);

    tmuxExec(['split-window', '-h']);

    const lastCall = mockedExecFileSync.mock.calls.at(-1);
    expect(lastCall).toBeDefined();
    const passedEnv = (lastCall![2] as { env?: NodeJS.ProcessEnv }).env;
    expect(passedEnv?.PSMUX_SESSION).toBe('psmux-session-1');
  });
});

describe('tmux command execution parity on Windows', () => {
  it('routes tmuxExec through COMSPEC when where resolves tmux.cmd', () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    vi.stubEnv('COMSPEC', 'C:\\Windows\\System32\\cmd.exe');

    mockedSpawnSync.mockClear();
    mockedExecFileSync.mockClear();
    mockedSpawnSync.mockReturnValueOnce({
      status: 0,
      stdout: 'C:\\Program Files\\psmux\\tmux.cmd\r\n',
      stderr: '',
      pid: 0,
      output: [],
      signal: null,
    } as ReturnType<typeof spawnSync>);
    mockedExecFileSync.mockReturnValue('ok' as any);

    tmuxExec(['list-sessions']);

    expect(mockedExecFileSync).toHaveBeenLastCalledWith(
      'C:\\Windows\\System32\\cmd.exe',
      ['/d', '/s', '/c', '"C:\\Program Files\\psmux\\tmux.cmd" list-sessions'],
      expect.objectContaining({ encoding: 'utf-8' }),
    );

    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  });

  it('routes tmuxSpawn through COMSPEC when where resolves tmux.cmd', () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    vi.stubEnv('COMSPEC', 'C:\\Windows\\System32\\cmd.exe');

    mockedSpawnSync.mockClear();
    mockedSpawnSync
      .mockReturnValueOnce({
        status: 0,
        stdout: 'C:\\Program Files\\psmux\\tmux.cmd\r\n',
        stderr: '',
        pid: 0,
        output: [],
        signal: null,
      } as ReturnType<typeof spawnSync>)
      .mockReturnValueOnce({
        status: 0,
        stdout: '',
        stderr: '',
        pid: 0,
        output: [],
        signal: null,
      } as ReturnType<typeof spawnSync>);

    tmuxSpawn(['list-panes']);

    expect(mockedSpawnSync).toHaveBeenLastCalledWith(
      'C:\\Windows\\System32\\cmd.exe',
      ['/d', '/s', '/c', '"C:\\Program Files\\psmux\\tmux.cmd" list-panes'],
      expect.objectContaining({ encoding: 'utf-8' }),
    );

    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  });

  it('quotes parenthesized tmux arguments when invoking through COMSPEC', () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    vi.stubEnv('COMSPEC', 'C:\\Windows\\System32\\cmd.exe');

    mockedSpawnSync.mockClear();
    mockedExecFileSync.mockClear();
    mockedSpawnSync.mockReturnValueOnce({
      status: 0,
      stdout: 'C:\\Program Files\\psmux\\tmux.cmd\r\n',
      stderr: '',
      pid: 0,
      output: [],
      signal: null,
    } as ReturnType<typeof spawnSync>);
    mockedExecFileSync.mockReturnValue('ok' as any);

    tmuxExec(['send-keys', 'foo(bar)']);

    expect(mockedExecFileSync).toHaveBeenLastCalledWith(
      'C:\\Windows\\System32\\cmd.exe',
      ['/d', '/s', '/c', '"C:\\Program Files\\psmux\\tmux.cmd" send-keys "foo(bar)"'],
      expect.objectContaining({ encoding: 'utf-8' }),
    );

    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  });
  it('uses argv execution for tmux format args on native Windows instead of POSIX shell quoting', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    vi.stubEnv('COMSPEC', 'C:\\Windows\\System32\\cmd.exe');
    mockedSpawnSync.mockClear();
    mockedExecFile.mockClear();
    mockedExec.mockClear();
    mockedSpawnSync.mockReturnValueOnce({
      status: 0,
      stdout: 'C:\\Program Files\\psmux\\tmux.cmd\r\n',
      stderr: '',
      pid: 0,
      output: [],
      signal: null,
    } as ReturnType<typeof spawnSync>);
    mockExecFileAsync('42\n');

    await tmuxCmdAsync(['display-message', '-p', '#{window_width}']);

    expect(mockedExec).not.toHaveBeenCalled();
    expect(mockedExecFile).toHaveBeenLastCalledWith(
      'C:\\Windows\\System32\\cmd.exe',
      ['/d', '/s', '/c', '"C:\\Program Files\\psmux\\tmux.cmd" display-message -p #{window_width}'],
      expect.objectContaining({ encoding: 'utf-8' }),
      expect.any(Function),
    );
  });

  it('keeps POSIX shell quoting for tmux format args outside native Windows', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    mockedExec.mockClear();
    mockedExecFile.mockClear();
    mockExecAsync('42\n');

    await tmuxCmdAsync(['display-message', '-p', '#{window_width}']);

    expect(mockedExecFile).not.toHaveBeenCalled();
    expect(mockedExec).toHaveBeenLastCalledWith(
      "tmux -u 'display-message' '-p' '#{window_width}'",
      expect.objectContaining({ encoding: 'utf-8' }),
      expect.any(Function),
    );
  });

  it('uses argv execution for tmux format args on Windows Git Bash (MSYSTEM=MINGW64) instead of POSIX shell quoting', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    vi.stubEnv('MSYSTEM', 'MINGW64');
    vi.stubEnv('MINGW_PREFIX', '/mingw64');
    vi.stubEnv('COMSPEC', 'C:\\Windows\\System32\\cmd.exe');
    mockedSpawnSync.mockClear();
    mockedExecFile.mockClear();
    mockedExec.mockClear();
    mockedSpawnSync.mockReturnValueOnce({
      status: 0,
      stdout: 'C:\\Program Files\\tmux.exe\r\n',
      stderr: '',
      pid: 0,
      output: [],
      signal: null,
    } as ReturnType<typeof spawnSync>);
    mockExecFileAsync('socket_path\tpid\n');

    await tmuxCmdAsync(['display-message', '-p', '#{socket_path}\t#{pid}']);

    // On Windows, even with MSYSTEM=MINGW64, execFile must be called (not exec with shell routing)
    expect(mockedExec).not.toHaveBeenCalled();
    expect(mockedExecFile).toHaveBeenLastCalledWith(
      'C:\\Program Files\\tmux.exe',
      ['display-message', '-p', '#{socket_path}\t#{pid}'],
      expect.objectContaining({ encoding: 'utf-8' }),
      expect.any(Function),
    );
  });
});

// ---------------------------------------------------------------------------
// isNativeWindowsShell
// ---------------------------------------------------------------------------
describe('isNativeWindowsShell', () => {
  it('keeps plain MSYS tmux on the POSIX path', () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    vi.stubEnv('MSYSTEM', 'MSYS');
    vi.stubEnv('MINGW_PREFIX', '');
    vi.stubEnv('SYSTEM', '');

    expect(isNativeWindowsShell()).toBe(false);
  });

  it('does not mistake SYSTEM for an MSYS shell marker', () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    vi.stubEnv('MSYSTEM', '');
    vi.stubEnv('MINGW_PREFIX', '');
    vi.stubEnv('SYSTEM', 'MSYS');

    expect(isNativeWindowsShell()).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// wrapWithLoginShell
// ---------------------------------------------------------------------------
describe('wrapWithLoginShell', () => {
  it('uses COMSPEC wrapping instead of Unix exec syntax on native Windows shells', () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    vi.stubEnv('COMSPEC', 'C:\\Windows\\System32\\cmd.exe');
    vi.stubEnv('SHELL', '');
    vi.stubEnv('HOME', 'C:\\Users\\test');

    const result = wrapWithLoginShell('claude --print');

    expect(result).toBe('C:\\Windows\\System32\\cmd.exe /d /s /c "claude --print"');
    expect(result).not.toContain('exec ');
    expect(result).not.toContain('-lc');
    expect(result).not.toContain('.bashrc');
    expect(result).not.toContain('.zshrc');

    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  });

  it('uses cmd-style argument quoting for Windows tmux shell commands', () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });

    expect(buildTmuxShellCommand('claude', ['--print', 'hello world'])).toBe('claude --print "hello world"');

    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  });

  it.skipIf(process.platform === 'win32')('removes an unset variable with env -u before the other assignments', () => {
    expect(buildTmuxShellCommandWithEnv('claude', ['--print'], { OMC_RECOVER: '1' }, ['CLAUDE_CONFIG_DIR']))
      .toBe("'env' '-u' 'CLAUDE_CONFIG_DIR' 'OMC_RECOVER=1' 'claude' '--print'");
  });

  it('clears an unset variable with set on native Windows', () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    vi.stubEnv('MSYSTEM', '');
    vi.stubEnv('MINGW_PREFIX', '');

    expect(buildTmuxShellCommandWithEnv('claude', ['--print'], { OMC_RECOVER: '1' }, ['CLAUDE_CONFIG_DIR']))
      .toBe('set "CLAUDE_CONFIG_DIR=" && set "OMC_RECOVER=1" && claude --print');

    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  });

  it('uses cmd-style env injection for Windows tmux shell commands', () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });

    expect(buildTmuxShellCommandWithEnv('claude', ['--print'], { CODEX_HOME: 'C:\\Users\\me\\codex home' }))
      .toBe('set "CODEX_HOME=C:\\Users\\me\\codex home" && claude --print');

    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  });

  it('escapes literal percent signs in native env assignments', () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });

    expect(buildTmuxShellCommandWithEnv('claude', [], { TOKEN: 'literal%PATH%' }))
      .toContain('set "TOKEN=literal%%PATH%%"');

    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  });

  it.each(['line\nbreak', 'line\rbreak', `nul\0value`])('rejects unsafe native env value %j', (value) => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });

    expect(() => buildTmuxShellCommandWithEnv('claude', [], { TOKEN: value })).toThrow(
      'Native Windows tmux command values cannot contain NUL, CR, or LF characters',
    );

    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  });

  it('keeps Unix login-shell wrapping on MSYS2 Windows', () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    vi.stubEnv('MSYSTEM', 'MINGW64');
    vi.stubEnv('SHELL', '/usr/bin/bash');
    vi.stubEnv('HOME', '/home/testuser');

    const result = wrapWithLoginShell('claude');

    expect(result).toContain('exec ');
    expect(result).toContain('-lc');
    expect(result).toContain('/home/testuser/.bashrc');

    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  });

  it('wraps command with login shell using $SHELL', () => {
    vi.stubEnv('SHELL', '/bin/zsh');
    const result = wrapWithLoginShell('claude --print');
    expect(result).toContain('/bin/zsh');
    expect(result).toContain('-lc');
    expect(result).toContain('claude --print');
    expect(result).toMatch(/^exec /);
  });

  it('defaults to /bin/sh when $SHELL is not set', () => {
    vi.stubEnv('SHELL', '');
    const result = wrapWithLoginShell('codex');
    expect(result).toContain('/bin/sh');
    expect(result).toContain('-lc');
  });

  it('properly quotes the inner command containing single quotes', () => {
    vi.stubEnv('SHELL', '/bin/zsh');
    const result = wrapWithLoginShell("perl -e 'print 1'");
    expect(result).toContain('-lc');
    expect(result).toContain('perl');
    expect(result).toContain('print 1');
  });

  it('uses exec to replace the outer shell process', () => {
    vi.stubEnv('SHELL', '/bin/bash');
    const result = wrapWithLoginShell('my-command');
    expect(result).toMatch(/^exec /);
  });

  it('works with complex multi-statement commands', () => {
    vi.stubEnv('SHELL', '/bin/zsh');
    const cmd = 'sleep 0.3; echo hello; claude --dangerously-skip-permissions';
    const result = wrapWithLoginShell(cmd);
    expect(result).toContain('/bin/zsh');
    expect(result).toContain('-lc');
    expect(result).toContain('sleep 0.3');
    expect(result).toContain('claude');
  });

  it('handles shells with unusual paths', () => {
    vi.stubEnv('SHELL', '/usr/local/bin/fish');
    const result = wrapWithLoginShell('codex');
    expect(result).toContain('/usr/local/bin/fish');
    expect(result).toContain('-lc');
  });

  it('sources ~/.zshrc for zsh shells', () => {
    vi.stubEnv('SHELL', '/bin/zsh');
    vi.stubEnv('HOME', '/home/testuser');
    const result = wrapWithLoginShell('claude');
    expect(result).toContain('.zshrc');
    expect(result).toContain('/home/testuser/.zshrc');
  });

  it('sources ~/.bashrc for bash shells', () => {
    vi.stubEnv('SHELL', '/bin/bash');
    vi.stubEnv('HOME', '/home/testuser');
    const result = wrapWithLoginShell('claude');
    expect(result).toContain('.bashrc');
    expect(result).toContain('/home/testuser/.bashrc');
  });

  it('sources ~/.fishrc for fish shells', () => {
    vi.stubEnv('SHELL', '/usr/local/bin/fish');
    vi.stubEnv('HOME', '/home/testuser');
    const result = wrapWithLoginShell('codex');
    expect(result).toContain('.fishrc');
    expect(result).toContain('/home/testuser/.fishrc');
  });

  it('skips rc sourcing when HOME is not set', () => {
    vi.stubEnv('SHELL', '/bin/zsh');
    vi.stubEnv('HOME', '');
    const result = wrapWithLoginShell('claude');
    expect(result).not.toContain('.zshrc');
    expect(result).toContain('claude');
  });

  it('uses conditional test before sourcing rc file', () => {
    vi.stubEnv('SHELL', '/bin/zsh');
    vi.stubEnv('HOME', '/home/testuser');
    const result = wrapWithLoginShell('claude');
    expect(result).toContain('[ -f');
    expect(result).toContain('] && .');
  });
});

// ---------------------------------------------------------------------------
// quoteShellArg
// ---------------------------------------------------------------------------
describe('quoteShellArg', () => {
  it('wraps value in single quotes', () => {
    expect(quoteShellArg('hello')).toBe("'hello'");
  });

  it('escapes embedded single quotes', () => {
    const result = quoteShellArg("it's");
    expect(result).toContain("'\"'\"'");
  });
});

// ---------------------------------------------------------------------------
// sanitizeTmuxToken
// ---------------------------------------------------------------------------
describe('sanitizeTmuxToken', () => {
  it('lowercases and replaces non-alphanumeric with hyphens', () => {
    expect(sanitizeTmuxToken('My_Project.Name')).toBe('my-project-name');
    expect(sanitizeTmuxToken('MyProject')).toBe('myproject');
    expect(sanitizeTmuxToken('my project!')).toBe('my-project');
  });

  it('strips leading and trailing hyphens', () => {
    expect(sanitizeTmuxToken('--hello--')).toBe('hello');
  });

  it('returns "unknown" for empty result', () => {
    expect(sanitizeTmuxToken('...')).toBe('unknown');
    expect(sanitizeTmuxToken('!!!')).toBe('unknown');
  });
});

// ---------------------------------------------------------------------------
// createHudWatchPane — login shell wrapping
// ---------------------------------------------------------------------------
describe('createHudWatchPane login shell wrapping', () => {
  it('wraps hudCmd with wrapWithLoginShell in source code', () => {
    // Verify the source uses wrapWithLoginShell for the HUD command
    const fs = require('fs');
    const path = require('path');
    const source = fs.readFileSync(
      path.join(__dirname, '..', 'tmux-utils.ts'),
      'utf-8'
    );
    expect(source).toContain('wrapWithLoginShell(hudCmd)');
  });
});

describe('HUD pane tmux server targeting', () => {
  it('creates HUD panes against the current tmux server', () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    vi.stubEnv('TMUX', '/tmp/tmux-100/default,123,0');
    mockedExecFileSync.mockReturnValue('%12\n' as any);

    expect(createHudWatchPane('/tmp/project', 'omc hud --watch')).toBe('%12');

    const lastCall = mockedExecFileSync.mock.calls.at(-1);
    expect(lastCall?.[1]?.slice(0, 2)).toEqual(['-u', 'split-window']);
    expect(lastCall?.[2]?.env?.TMUX).toBe('/tmp/tmux-100/default,123,0');
  });

  it('lists HUD panes against the current tmux server', () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    vi.stubEnv('TMUX', '/tmp/tmux-100/default,123,0');
    mockedExecFileSync.mockReturnValue('%2\tnode\tnode /tmp/omc.js hud --watch\n' as any);

    expect(listHudWatchPaneIdsInCurrentWindow()).toEqual(['%2']);

    const lastCall = mockedExecFileSync.mock.calls.at(-1);
    expect(lastCall?.[1]).toEqual(['-u', 'list-panes', '-F', '#{pane_id}\t#{pane_current_command}\t#{pane_start_command}']);
    expect(lastCall?.[2]?.env?.TMUX).toBe('/tmp/tmux-100/default,123,0');
  });

  it('kills HUD panes against the current tmux server', () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    vi.stubEnv('TMUX', '/tmp/tmux-100/default,123,0');
    mockedExecFileSync.mockReturnValue('' as any);

    killTmuxPane('%9');

    const lastCall = mockedExecFileSync.mock.calls.at(-1);
    expect(lastCall?.[1]).toEqual(['-u', 'kill-pane', '-t', '%9']);
    expect(lastCall?.[2]?.env?.TMUX).toBe('/tmp/tmux-100/default,123,0');
  });
});
