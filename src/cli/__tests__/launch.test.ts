/**
 * Tests for src/cli/launch.ts
 *
 * Covers:
 * - Exit code propagation (runClaude direct / inside-tmux)
 * - No OMC HUD pane spawning in tmux launch paths
 */

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    execFileSync: vi.fn(),
    spawnSync: vi.fn(),
  };
});

vi.mock('../tmux-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tmux-utils.js')>();
  return {
    ...actual,
    resolveLaunchPolicy: vi.fn(),
    buildTmuxSessionName: vi.fn(() => 'test-session'),
    buildTmuxShellCommand: vi.fn(actual.buildTmuxShellCommand),
    buildTmuxShellCommandWithEnv: vi.fn(actual.buildTmuxShellCommandWithEnv),
    isNativeWindowsShell: vi.fn(actual.isNativeWindowsShell),
    wrapWithLoginShell: vi.fn(actual.wrapWithLoginShell),
    quoteShellArg: vi.fn(actual.quoteShellArg),
    isClaudeAvailable: vi.fn(() => true),
    isTmuxAvailable: vi.fn(() => true),
    tmuxExec: vi.fn(),
  };
});

import { isSensitiveTmuxEnvironmentVariable, runClaude, launchCommand, extractNotifyFlag, extractOpenClawFlag, extractTelegramFlag, extractDiscordFlag, extractSlackFlag, extractWebhookFlag, normalizeClaudeLaunchArgs, isPrintMode, prepareOmcLaunchConfigDir, buildEnvExportPrefix, buildSensitiveEnvFilePrefix, buildTmuxClaudeCommand, hasMadmaxFlag, TMUX_ENV_FORWARD } from '../launch.js';
import {
  resolveLaunchPolicy,
  buildTmuxShellCommand,
  buildTmuxShellCommandWithEnv,
  isNativeWindowsShell,
  wrapWithLoginShell,
  quoteShellArg,
  isClaudeAvailable,
  isTmuxAvailable,
  tmuxExec,
} from '../tmux-utils.js';

function mockValidTmuxPane(): void {
  vi.mocked(tmuxExec).mockImplementation((args: string[]) => {
    if (args[0] === 'display-message' && args.includes('#S')) return 'test-session';
    if (args[0] === 'display-message' && args.includes('#{pane_id}')) return process.env.TMUX_PANE ?? '';
    return '';
  });
}

// ---------------------------------------------------------------------------
// extractNotifyFlag
// ---------------------------------------------------------------------------
describe('extractNotifyFlag', () => {
  it('returns notifyEnabled=true with no --notify flag', () => {
    const result = extractNotifyFlag(['--madmax']);
    expect(result.notifyEnabled).toBe(true);
    expect(result.remainingArgs).toEqual(['--madmax']);
  });

  it('disables notifications with --notify false', () => {
    const result = extractNotifyFlag(['--notify', 'false']);
    expect(result.notifyEnabled).toBe(false);
    expect(result.remainingArgs).toEqual([]);
  });

  it('disables notifications with --notify=false', () => {
    const result = extractNotifyFlag(['--notify=false']);
    expect(result.notifyEnabled).toBe(false);
  });

  it('disables notifications with --notify 0', () => {
    const result = extractNotifyFlag(['--notify', '0']);
    expect(result.notifyEnabled).toBe(false);
  });

  it('keeps notifications enabled with --notify true', () => {
    const result = extractNotifyFlag(['--notify', 'true']);
    expect(result.notifyEnabled).toBe(true);
  });

  it('treats bare --notify as enabled and strips it', () => {
    const result = extractNotifyFlag(['--notify', '--print']);
    expect(result.notifyEnabled).toBe(true);
    expect(result.remainingArgs).toEqual(['--print']);
  });

  it('does not consume the next flag after bare --notify', () => {
    const result = extractNotifyFlag(['--notify', '--discord']);
    expect(result.notifyEnabled).toBe(true);
    expect(result.remainingArgs).toEqual(['--discord']);
  });

  it('strips --notify from remainingArgs', () => {
    const result = extractNotifyFlag(['--madmax', '--notify', 'false', '--print']);
    expect(result.remainingArgs).toEqual(['--madmax', '--print']);
  });
});

// ---------------------------------------------------------------------------
// normalizeClaudeLaunchArgs
// ---------------------------------------------------------------------------
describe('normalizeClaudeLaunchArgs', () => {
  it('maps --madmax to --dangerously-skip-permissions', () => {
    expect(normalizeClaudeLaunchArgs(['--madmax'])).toEqual([
      '--dangerously-skip-permissions',
    ]);
  });

  it('maps --yolo to --dangerously-skip-permissions', () => {
    expect(normalizeClaudeLaunchArgs(['--yolo'])).toEqual([
      '--dangerously-skip-permissions',
    ]);
  });

  it('deduplicates --dangerously-skip-permissions', () => {
    const result = normalizeClaudeLaunchArgs([
      '--madmax',
      '--dangerously-skip-permissions',
    ]);
    expect(
      result.filter((a) => a === '--dangerously-skip-permissions'),
    ).toHaveLength(1);
  });

  it('passes unknown flags through unchanged', () => {
    expect(normalizeClaudeLaunchArgs(['--print', '--verbose'])).toEqual([
      '--print',
      '--verbose',
    ]);
  });
});

// ---------------------------------------------------------------------------
// runClaude — exit code propagation
// ---------------------------------------------------------------------------
describe('runClaude — exit code propagation', () => {
  let processExitSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    process.env.OMC_TEAM_MULTIPLEXER = 'tmux';
  });

  beforeEach(() => {
    vi.resetAllMocks();
    processExitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    stderrSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    processExitSpy.mockRestore();
    stderrSpy.mockRestore();
  });

  describe('direct policy', () => {
    beforeEach(() => {
      (resolveLaunchPolicy as ReturnType<typeof vi.fn>).mockReturnValue('direct');
    });

    it('bypasses tmux for --print mode', () => {
      (execFileSync as ReturnType<typeof vi.fn>).mockReturnValue(Buffer.from(''));

      runClaude('/tmp', ['--print'], 'sid');

      // isPrintMode short-circuits before resolveLaunchPolicy is called
      expect(resolveLaunchPolicy).not.toHaveBeenCalled();
      expect(vi.mocked(execFileSync).mock.calls.find(([cmd]) => cmd === 'tmux')).toBeUndefined();
      expect(vi.mocked(execFileSync).mock.calls.find(([cmd]) => cmd === 'claude')?.[1]).toEqual(['--print']);
    });

    it('propagates Claude non-zero exit code', () => {
      const err = Object.assign(new Error('Command failed'), { status: 2 });
      (execFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => { throw err; });

      runClaude('/tmp', [], 'sid');

      expect(processExitSpy).toHaveBeenCalledWith(2);
    });

    it('exits with code 1 when status is null', () => {
      const err = Object.assign(new Error('Command failed'), { status: null });
      (execFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => { throw err; });

      runClaude('/tmp', [], 'sid');

      expect(processExitSpy).toHaveBeenCalledWith(1);
    });

    it('exits with code 1 on ENOENT', () => {
      const err = Object.assign(new Error('Not found'), { code: 'ENOENT' });
      (execFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => { throw err; });

      runClaude('/tmp', [], 'sid');

      expect(processExitSpy).toHaveBeenCalledWith(1);
    });

    it('does not call process.exit on success', () => {
      (execFileSync as ReturnType<typeof vi.fn>).mockReturnValue(Buffer.from(''));

      runClaude('/tmp', [], 'sid');

      expect(processExitSpy).not.toHaveBeenCalled();
    });

    it('launches claude via COMSPEC with verbatim args on win32 (no shell:true, #4154)', () => {
      const originalPlatform = process.platform;
      const originalComspec = process.env.COMSPEC;
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      process.env.COMSPEC = 'C:\\Windows\\System32\\cmd.exe';
      try {
        vi.mocked(spawnSync).mockReturnValue({ status: 0 } as ReturnType<typeof spawnSync>);

        runClaude('/tmp', ['--resume', 'a b'], 'sid');

        expect(vi.mocked(execFileSync)).not.toHaveBeenCalled();
        expect(vi.mocked(spawnSync)).toHaveBeenCalledWith(
          'C:\\Windows\\System32\\cmd.exe',
          ['/d', '/s', '/c', 'claude --resume "a b"'],
          { cwd: '/tmp', stdio: 'inherit', windowsVerbatimArguments: true },
        );
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
        if (originalComspec === undefined) delete process.env.COMSPEC;
        else process.env.COMSPEC = originalComspec;
      }
    });

    it('maps cmd.exe exit 9009 on win32 to the claude-not-found error', () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        vi.mocked(spawnSync).mockReturnValue({ status: 9009 } as ReturnType<typeof spawnSync>);
        runClaude('/tmp', [], 'sid');
        expect(errSpy).toHaveBeenCalledWith('[omc] Error: claude CLI not found in PATH.');
        expect(exitSpy).toHaveBeenCalledWith(1);
      } finally {
        exitSpy.mockRestore();
        errSpy.mockRestore();
        Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
      }
    });
  });

  describe('inside-tmux policy', () => {
    beforeEach(() => {
      (resolveLaunchPolicy as ReturnType<typeof vi.fn>).mockReturnValue('inside-tmux');
      process.env.TMUX_PANE = '%0';
      mockValidTmuxPane();
    });

    afterEach(() => {
      delete process.env.TMUX_PANE;
    });

    it('propagates Claude non-zero exit code', () => {
      const err = Object.assign(new Error('Command failed'), { status: 3 });
      vi.mocked(tmuxExec).mockImplementation((args: string[]) => {
        if (args[0] === 'display-message') return '%0';
        if (args[0] === 'respawn-pane') throw err;
        return '';
      });

      runClaude('/tmp', [], 'sid');

      expect(processExitSpy).toHaveBeenCalledWith(3);
    });

    it('exits with code 1 when status is null', () => {
      const err = Object.assign(new Error('Command failed'), { status: null });
      vi.mocked(tmuxExec).mockImplementation((args: string[]) => {
        if (args[0] === 'display-message') return '%0';
        if (args[0] === 'respawn-pane') throw err;
        return '';
      });

      runClaude('/tmp', [], 'sid');

      expect(processExitSpy).toHaveBeenCalledWith(1);
    });

    it('respawns the current pane on win32 so claude.cmd replaces the launcher', () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      vi.mocked(isNativeWindowsShell).mockReturnValue(true);

      runClaude('/tmp', ['--continue'], 'sid');

      expect(vi.mocked(tmuxExec)).toHaveBeenCalledWith(
        ['respawn-pane', '-k', '-t', '%0', '-c', '/tmp', '--', expect.stringContaining('claude')],
        { stdio: 'inherit' },
      );

      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    });

    it('fails safely without an invoking pane id', () => {
      delete process.env.TMUX_PANE;

      runClaude('/tmp', [], 'sid');

      expect(processExitSpy).toHaveBeenCalledWith(1);
      expect(stderrSpy).toHaveBeenCalledWith(
        '[omc] Error: unable to identify the invoking tmux pane; refusing to respawn Claude.',
      );
      expect(vi.mocked(tmuxExec).mock.calls.some(([args]) => args[0] === 'respawn-pane')).toBe(false);
      expect(vi.mocked(tmuxExec).mock.calls.some(([args]) => args[0] === 'set-option')).toBe(false);
    });

    it('fails safely when TMUX_PANE is stale', () => {
      process.env.TMUX_PANE = '%999';
      vi.mocked(tmuxExec).mockImplementation((args: string[]) => {
        if (args[0] === 'display-message') return '%0';
        return '';
      });

      runClaude('/tmp', [], 'sid');

      expect(processExitSpy).toHaveBeenCalledWith(1);
      expect(stderrSpy).toHaveBeenCalledWith(
        '[omc] Error: unable to identify the invoking tmux pane; refusing to respawn Claude.',
      );
      expect(vi.mocked(tmuxExec).mock.calls.some(([args]) => args[0] === 'respawn-pane')).toBe(false);
      expect(vi.mocked(tmuxExec).mock.calls.some(([args]) => args[0] === 'set-option')).toBe(false);
    });

    it('authenticates TMUX_PANE against the invoking client instead of targeting it', () => {
      process.env.TMUX_PANE = '%1';
      vi.mocked(tmuxExec).mockImplementation((args: string[]) => {
        if (args[0] === 'display-message' && args.includes('#{pane_id}')) return '%0';
        return '';
      });

      runClaude('/tmp', [], 'sid');

      const paneQuery = vi.mocked(tmuxExec).mock.calls.find(
        ([args]) => args[0] === 'display-message' && args.includes('#{pane_id}'),
      )?.[0] ?? [];
      expect(paneQuery).not.toContain('-t');
      expect(processExitSpy).toHaveBeenCalledWith(1);
      expect(vi.mocked(tmuxExec).mock.calls.some(([args]) => args[0] === 'set-option')).toBe(false);
      expect(vi.mocked(tmuxExec).mock.calls.some(([args]) => args[0] === 'respawn-pane')).toBe(false);
    });

    it('keeps the command separator limited to the native Windows psmux path', () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      vi.mocked(isNativeWindowsShell).mockReturnValue(true);

      runClaude('/tmp', ['--continue'], 'sid');

      const windowsRespawn = vi.mocked(tmuxExec).mock.calls.find(([args]) => args[0] === 'respawn-pane')?.[0] ?? [];
      expect(windowsRespawn.at(-2)).toBe('--');
      expect(String(windowsRespawn.at(-1))).toContain('claude');

      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
      vi.clearAllMocks();
      process.env.TMUX_PANE = '%0';
      mockValidTmuxPane();
      vi.mocked(isNativeWindowsShell).mockReturnValue(false);
      runClaude('/tmp', ['--continue'], 'sid');
      const posixRespawn = vi.mocked(tmuxExec).mock.calls.find(([args]) => args[0] === 'respawn-pane')?.[0] ?? [];
      expect(posixRespawn).not.toContain('--');
    });

    it('forwards effective provider credentials without putting the value on a command line', () => {
      const savedApiKey = process.env.ANTHROPIC_API_KEY;
      const secret = "key with spaces; it's still one value";
      // Clear other credential-shaped variables from the host shell so the
      // env.sh body anchor below is deterministic on dev machines.
      const savedSensitive: Record<string, string | undefined> = {};
      for (const key of Object.keys(process.env)) {
        if (key !== 'ANTHROPIC_API_KEY' && isSensitiveTmuxEnvironmentVariable(key)) {
          savedSensitive[key] = process.env[key];
          delete process.env[key];
        }
      }
      process.env.ANTHROPIC_API_KEY = secret;
      try {
        runClaude('/tmp', [], 'sid');
        const command = String(
          vi.mocked(tmuxExec).mock.calls.find(([args]) => args[0] === 'respawn-pane')?.[0].at(-1),
        );
        // The command reaches tmux as an argument, so anything interpolated
        // into it is readable via /proc/<pid>/cmdline and
        // #{pane_start_command}. The credential must travel by 0600 file.
        expect(command).not.toContain(secret);
        expect(command).not.toContain('key with spaces');
        expect(command).toMatch(/omc-launch-env-[^'\s]*\/env\.sh/);
        expect(command).toContain('rm -f ');

        const envFile = command.match(/(\/[^'\s]*omc-launch-env-[^'\s]*\/env\.sh)/)?.[1];
        expect(envFile).toBeDefined();
        expect(lstatSync(envFile as string).mode & 0o777).toBe(0o600);
        const body = readFileSync(envFile as string, 'utf8');
        // Shell-quoted in the file, so assert the export shape plus the
        // distinctive payload rather than the raw value.
        expect(body).toMatch(/^export ANTHROPIC_API_KEY='/);
        expect(body).toContain('key with spaces');
        expect(body).toContain('still one value');
        rmSync(dirname(envFile as string), { recursive: true, force: true });
      } finally {
        for (const [key, value] of Object.entries(savedSensitive)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        if (savedApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
        else process.env.ANTHROPIC_API_KEY = savedApiKey;
      }
    });

    it('keeps provider credentials off the native psmux respawn command line', () => {
      const originalPlatform = process.platform;
      const savedApiKey = process.env.ANTHROPIC_API_KEY;
      const secret = 'native-respawn-secret';
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      process.env.ANTHROPIC_API_KEY = secret;
      vi.mocked(isNativeWindowsShell).mockReturnValue(true);

      try {
        runClaude('/tmp', [], 'sid');
        const command = String(
          vi.mocked(tmuxExec).mock.calls.find(([args]) => args[0] === 'respawn-pane')?.[0].at(-1),
        );
        expect(command).not.toContain(secret);
        expect(command).toContain('call ');
        expect(command).toContain('env.cmd');
        const envFileMatch = command.match(/call (?:"([^"]+)"|(\S+env\.cmd))/);
        const envFile = envFileMatch?.[1] ?? envFileMatch?.[2];
        expect(envFile).toBeDefined();
        expect(readFileSync(envFile as string, 'utf8')).toContain(`set "ANTHROPIC_API_KEY=${secret}"`);
        rmSync(dirname(envFile as string), { recursive: true, force: true });
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
        if (savedApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
        else process.env.ANTHROPIC_API_KEY = savedApiKey;
      }
    });

    it('keeps non-sensitive forwarded variables in the inline export prefix', () => {
      const savedNotify = process.env.OMC_NOTIFY;
      process.env.OMC_NOTIFY = 'plain value';
      try {
        runClaude('/tmp', [], 'sid');
        const command = String(
          vi.mocked(tmuxExec).mock.calls.find(([args]) => args[0] === 'respawn-pane')?.[0].at(-1),
        );
        expect(command).toContain('export OMC_NOTIFY=');
        expect(command).toContain('plain value');
      } finally {
        if (savedNotify === undefined) delete process.env.OMC_NOTIFY;
        else process.env.OMC_NOTIFY = savedNotify;
      }
    });

    it('exits with code 1 on ENOENT', () => {
      const err = Object.assign(new Error('Not found'), { code: 'ENOENT' });
      vi.mocked(tmuxExec).mockImplementation((args: string[]) => {
        if (args[0] === 'display-message') return '%0';
        if (args[0] === 'respawn-pane') throw err;
        return '';
      });

      runClaude('/tmp', [], 'sid');

      expect(processExitSpy).toHaveBeenCalledWith(1);
    });

    it('does not call process.exit on success', () => {
      mockValidTmuxPane();

      runClaude('/tmp', [], 'sid');

      expect(processExitSpy).not.toHaveBeenCalled();
      expect(vi.mocked(tmuxExec).mock.calls.some(([args]) => args[0] === 'respawn-pane')).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------
// runClaude — OMC HUD pane spawning disabled
// ---------------------------------------------------------------------------
describe('runClaude OMC HUD behavior', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    (execFileSync as ReturnType<typeof vi.fn>).mockReturnValue(Buffer.from(''));
  });

  afterEach(() => {
    delete process.env.TMUX_PANE;
  });

  it('does not build an omc hud --watch command inside tmux', () => {
    (resolveLaunchPolicy as ReturnType<typeof vi.fn>).mockReturnValue('inside-tmux');
    process.env.TMUX_PANE = '%0';
    mockValidTmuxPane();

    runClaude('/tmp/cwd', [], 'test-session');

    const calls = vi.mocked(buildTmuxShellCommand).mock.calls;
    const omcHudCall = calls.find(
      ([cmd, args]) => cmd === 'node' && Array.isArray(args) && args.includes('hud'),
    );
    expect(omcHudCall).toBeUndefined();
  });

  it('does not add split-window HUD pane args when launching outside tmux', () => {
    (resolveLaunchPolicy as ReturnType<typeof vi.fn>).mockReturnValue('outside-tmux');

    runClaude('/tmp/cwd', [], 'test-session');

    const tmuxCalls = vi.mocked(tmuxExec).mock.calls;
    expect(tmuxCalls.length).toBeGreaterThan(0);
    expect(tmuxCalls.every(([args]) => !args.includes('split-window'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// runClaude — outside-tmux mouse scrolling (issue #890 regression guard)
// ---------------------------------------------------------------------------
describe('runClaude outside-tmux — mouse scrolling (issue #890)', () => {
  let processExitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetAllMocks();
    processExitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    (resolveLaunchPolicy as ReturnType<typeof vi.fn>).mockReturnValue('outside-tmux');
    (execFileSync as ReturnType<typeof vi.fn>).mockReturnValue(Buffer.from(''));
  });

  afterEach(() => {
    processExitSpy.mockRestore();
  });

  it('uses session-targeted mouse option instead of global (-t sessionName, not -g)', () => {
    runClaude('/tmp', [], 'sid');

    const tmuxCalls = vi.mocked(tmuxExec).mock.calls;
    const tmuxCall = tmuxCalls.find(([args]) => args[0] === 'set-option' && args.includes('mouse'));
    expect(tmuxCall).toBeDefined();

    const tmuxArgs = tmuxCall![0];
    expect(tmuxArgs).toContain('-t');
    const tIdx = tmuxArgs.indexOf('-t');
    expect(tmuxArgs[tIdx + 1]).toBe('test-session');
    expect(tmuxArgs).toContain('mouse');
    expect(tmuxArgs).toContain('on');
    expect(tmuxArgs).not.toContain('-g');
  });

  it('does not set terminal-overrides in tmux args', () => {
    runClaude('/tmp', [], 'sid');

    const tmuxCalls = vi.mocked(tmuxExec).mock.calls;
    const tmuxCall = tmuxCalls.find(([args]) => args[0] === 'new-session');
    expect(tmuxCall).toBeDefined();
    const tmuxArgs = tmuxCall![0];

    expect(tmuxArgs).not.toContain('terminal-overrides');
    expect(tmuxArgs).not.toContain('*:smcup@:rmcup@');
  });

  it('places mouse mode setup before attach-session', () => {
    runClaude('/tmp', [], 'sid');

    const tmuxCalls = vi.mocked(tmuxExec).mock.calls.map(([args]) => args);
    const mouseIdx = tmuxCalls.findIndex((args) => args[0] === 'set-option' && args.includes('mouse'));
    const attachIdx = tmuxCalls.findIndex((args) => args[0] === 'attach-session');
    expect(mouseIdx).toBeGreaterThanOrEqual(0);
    expect(attachIdx).toBeGreaterThanOrEqual(0);
    expect(mouseIdx).toBeLessThan(attachIdx);
  });


  it('applies session-scoped OSC 52 clipboard options before attach-session', () => {
    runClaude('/tmp', [], 'sid');

    const tmuxCalls = vi.mocked(tmuxExec).mock.calls.map(([args]) => args);
    expect(tmuxCalls).toContainEqual(['set-option', '-t', 'test-session', 'set-clipboard', 'on']);
    expect(tmuxCalls).toContainEqual(['show-options', '-t', 'test-session', '-v', 'terminal-features']);
    expect(tmuxCalls).toContainEqual(['set-option', '-at', 'test-session', 'terminal-features', ',*:clipboard']);
    expect(tmuxCalls.find((args) => args.includes('set-clipboard'))).not.toContain('-g');

    const clipboardIdx = tmuxCalls.findIndex((args) => args.includes('set-clipboard'));
    const attachIdx = tmuxCalls.findIndex((args) => args[0] === 'attach-session');
    expect(clipboardIdx).toBeGreaterThanOrEqual(0);
    expect(attachIdx).toBeGreaterThan(clipboardIdx);
  });

  it('preserves a valid detached session when attach-session is interrupted', () => {
    vi.mocked(tmuxExec).mockImplementation((args: string[]) => {
      if (args[0] === 'attach-session') {
        throw new Error('attach interrupted');
      }
      return '';
    });

    runClaude('/tmp', [], 'sid');

    // show-environment queries are matched by their arguments; the session flow is what this test pins.
    const tmuxCalls = vi.mocked(tmuxExec).mock.calls
      .map(([args]) => args)
      .filter((args) => args[0] !== 'show-environment');
    expect(tmuxCalls.map((args) => args[0])).toEqual([
      'new-session',
      'set-option',
      'show-options',
      'set-option',
      'set-option',
      'attach-session',
      'has-session',
    ]);
    expect(tmuxCalls.some((args) => args[0] === 'kill-session')).toBe(false);
    expect(vi.mocked(execFileSync).mock.calls.find(([cmd]) => cmd === 'claude')).toBeUndefined();
    expect(processExitSpy).not.toHaveBeenCalled();
  });

  it('falls back to direct launch when detached session creation fails', () => {
    vi.mocked(tmuxExec).mockImplementation((args: string[]) => {
      if (args[0] === 'new-session') {
        throw new Error('tmux launch failed');
      }
      return '';
    });

    runClaude('/tmp', ['--dangerously-skip-permissions'], 'sid');

    const sessionCalls = vi.mocked(tmuxExec).mock.calls.filter(([args]) => args[0] !== 'show-environment');
    expect(sessionCalls).toHaveLength(1);
    expect(sessionCalls[0][0][0]).toBe('new-session');
    expect(vi.mocked(execFileSync).mock.calls.find(([cmd, args]) => cmd === 'claude' && (args as string[])[0] === '--dangerously-skip-permissions')).toBeDefined();
  });

  it('cleans secure credential artifacts before falling back after new-session failure', () => {
    const savedApiKey = process.env.ANTHROPIC_API_KEY;
    const secret = 'new-session-failure-secret';
    process.env.ANTHROPIC_API_KEY = secret;
    vi.mocked(isNativeWindowsShell).mockReturnValue(false);
    vi.mocked(tmuxExec).mockImplementation((args: string[]) => {
      if (args[0] === 'new-session') throw new Error('tmux launch failed');
      return '';
    });

    try {
      runClaude('/tmp', [], 'sid');

      // show-environment may run before new-session, so the launch command is taken from the new-session call.
      const newSessionCall = vi.mocked(tmuxExec).mock.calls.find(([args]) => args[0] === 'new-session');
      const command = String(newSessionCall?.[0].at(-1));
      const envFile = command.match(/(\/[^'\s]*omc-launch-env-[^'\s]*\/env\.sh)/)?.[1];
      expect(envFile).toBeDefined();
      expect(existsSync(envFile as string)).toBe(false);
      expect(existsSync(dirname(envFile as string))).toBe(false);
    } finally {
      if (savedApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = savedApiKey;
    }
  });
});

// ---------------------------------------------------------------------------
// runClaude — inside-tmux mouse configuration (issue #890)
// ---------------------------------------------------------------------------
describe('runClaude inside-tmux — mouse configuration (issue #890)', () => {
  let processExitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetAllMocks();
    processExitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    (resolveLaunchPolicy as ReturnType<typeof vi.fn>).mockReturnValue('inside-tmux');
    (execFileSync as ReturnType<typeof vi.fn>).mockReturnValue(Buffer.from(''));
    process.env.TMUX_PANE = '%0';
    mockValidTmuxPane();
  });

  afterEach(() => {
    processExitSpy.mockRestore();
    delete process.env.TMUX_PANE;
  });

  it('enables mouse mode before launching claude', () => {
    runClaude('/tmp', [], 'sid');

    // tmuxExec should have been called for mouse config
    const tmuxCalls = vi.mocked(tmuxExec).mock.calls;
    const mouseCall = tmuxCalls.find(([args]) => args[0] === 'set-option' && args.includes('mouse'));
    expect(mouseCall?.[0]).toEqual(['set-option', 'mouse', 'on']);

    // respawn-pane should replace the launcher with Claude in the current pane
    const respawnCall = vi.mocked(tmuxExec).mock.calls.find(([args]) => args[0] === 'respawn-pane');
    expect(respawnCall).toBeDefined();
    expect(String(respawnCall?.[0].at(-1))).toContain('claude');
  });

  it('still launches claude even if tmux mouse config fails', () => {
    vi.mocked(tmuxExec).mockImplementation((args: string[]) => {
      if (args[0] === 'display-message') return '%0';
      if (args[0] === 'set-option') throw new Error('tmux set-option failed');
      return '';
    });

    runClaude('/tmp', [], 'sid');

    // tmux calls fail but the pane respawn should still be attempted
    const calls = vi.mocked(tmuxExec).mock.calls;
    const respawnCall = calls.find(([args]) => args[0] === 'respawn-pane');
    expect(respawnCall).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// buildTmuxClaudeCommand — pane process identity (issue #4005)
// ---------------------------------------------------------------------------
describe('buildTmuxClaudeCommand — pane process identity (issue #4005)', () => {
  it('unsets a supported variable the launching shell lacks, so a reused pane drops its stale value', () => {
    const saved = process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CLAUDE_CONFIG_DIR;
    try {
      const command = buildTmuxClaudeCommand([]);

      expect(command).toContain("env -u 'CLAUDE_CONFIG_DIR' ");
    } finally {
      if (saved !== undefined) process.env.CLAUDE_CONFIG_DIR = saved;
    }
  });

  it('unsets a supported variable only the tmux global scope exports, so a reused pane drops it', () => {
    const saved = process.env.CLAUDE_CODE_TEST_SERVER_ONLY;
    delete process.env.CLAUDE_CODE_TEST_SERVER_ONLY;
    vi.mocked(tmuxExec).mockImplementation((args: string[]) => (
      args.join(' ') === 'show-environment -g' ? 'CLAUDE_CODE_TEST_SERVER_ONLY=stale\n' : ''
    ));
    try {
      const command = buildTmuxClaudeCommand([]);

      expect(command).toContain("-u 'CLAUDE_CODE_TEST_SERVER_ONLY' ");
    } finally {
      vi.mocked(tmuxExec).mockReset();
      if (saved !== undefined) process.env.CLAUDE_CODE_TEST_SERVER_ONLY = saved;
    }
  });

  it('still builds the launch command when the tmux server cannot be queried', () => {
    vi.mocked(tmuxExec).mockImplementation(() => {
      throw new Error('no server running');
    });
    try {
      const command = buildTmuxClaudeCommand([]);

      expect(command).toContain('command -v claude');
    } finally {
      vi.mocked(tmuxExec).mockReset();
    }
  });

  it('uses real nested POSIX quoting and exec-replaces into claude', () => {
    const args = ['--model', 'sonnet', 'prompt with spaces', "it's"];
    const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
    const pathologicalConfigDir = `value with spaces; it's "$HOME" $(printf unsafe)`;
    process.env.CLAUDE_CONFIG_DIR = pathologicalConfigDir;
    vi.mocked(isNativeWindowsShell).mockReturnValue(false);

    try {
      const command = buildTmuxClaudeCommand(args);

      expect(command).toContain('CLAUDE_CONFIG_DIR');
      expect(command).toContain('value with spaces');
      expect(command).toContain('$HOME');
      expect(command).toContain('command -v claude');
      expect(command).toContain('claude CLI not found in PATH.');
      expect(command).toContain('exit 127; }; ');
      expect(command).toContain('exec');
      expect(command).toContain('claude');
      expect(vi.mocked(buildTmuxShellCommand)).toHaveBeenCalledWith('claude', args);
      const execIndex = command.lastIndexOf('exec ');
      expect(execIndex).toBeGreaterThanOrEqual(0);
      // The pane's final process image must be the agent binary, never a node
      // wrapper. Only the exec target is asserted: forwarded values such as PATH
      // legitimately mention node on toolchain-provisioned machines.
      const execTarget = command.slice(execIndex);
      expect(execTarget).toContain('claude');
      expect(execTarget).not.toMatch(/\bnode\b/);
    } finally {
      if (savedConfigDir === undefined) {
        delete process.env.CLAUDE_CONFIG_DIR;
      } else {
        process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
      }
    }
  });

  it('groups the native Windows availability guard before the env and Claude chain', () => {
    const originalPlatform = process.platform;
    const originalEnv = { ...process.env };
    const originalNativeWindowsImplementation = vi.mocked(isNativeWindowsShell).getMockImplementation();

    try {
      for (const name of Object.keys(process.env)) delete process.env[name];
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      process.env.CLAUDE_CONFIG_DIR = '/tmp/omc-native-windows-test';
      vi.mocked(isNativeWindowsShell).mockReturnValue(true);

      const command = buildTmuxClaudeCommand([]);
      const shellCommandMarker = '/c "';
      const shellCommandIndex = command.indexOf(shellCommandMarker);
      expect(shellCommandIndex).toBeGreaterThanOrEqual(0);
      const nativeCommand = command
        .slice(shellCommandIndex + shellCommandMarker.length, -1)
        .replace(/""/g, '"');

      // Security: NoDefaultCurrentDirectoryInExePath must be set before where check
      expect(nativeCommand).toMatch(
        /^set "NoDefaultCurrentDirectoryInExePath=1" && (?:set "[^"=]+=" & )*\(where claude >nul 2>nul \|\| \(echo \[omc\] Error: claude CLI not found in PATH\. 1>&2 & exit \/b 1\)\) && /,
      );
      expect(nativeCommand).toContain(
        ')) && exec set "CLAUDE_CONFIG_DIR=/tmp/omc-native-windows-test" && claude',
      );
      const guardSeparator = nativeCommand.indexOf(')) && ');
      expect(guardSeparator).toBeGreaterThanOrEqual(0);
      const claudeIndex = nativeCommand.indexOf('claude', guardSeparator + ')) && '.length);
      expect(claudeIndex).toBeGreaterThan(guardSeparator);
    } finally {
      for (const name of Object.keys(process.env)) delete process.env[name];
      Object.assign(process.env, originalEnv);
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
      if (originalNativeWindowsImplementation) {
        vi.mocked(isNativeWindowsShell).mockImplementation(originalNativeWindowsImplementation);
      } else {
        vi.mocked(isNativeWindowsShell).mockReset();
      }
    }
  });

  it('unsets stale Windows variables inside the cmd wrapper, after the NoDefault prefix', () => {
    const originalPlatform = process.platform;
    const originalEnv = { ...process.env };
    const originalNativeWindowsImplementation = vi.mocked(isNativeWindowsShell).getMockImplementation();

    try {
      for (const name of Object.keys(process.env)) delete process.env[name];
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      vi.mocked(isNativeWindowsShell).mockReturnValue(true);

      const command = buildTmuxClaudeCommand([]);
      const wrapperIndex = command.indexOf('/d /s /c "');
      expect(wrapperIndex).toBeGreaterThan(0);
      // The unsets run inside the cmd wrapper, after the NoDefault prefix and before the guarded chain.
      const inner = command.slice(wrapperIndex + '/d /s /c "'.length).replace(/""/g, '"');
      expect(command.slice(0, wrapperIndex)).not.toContain('set "');
      expect(inner).toMatch(/^set "NoDefaultCurrentDirectoryInExePath=1" && set "/);
      expect(inner).toContain('set "CLAUDE_CONFIG_DIR=" & ');
    } finally {
      for (const name of Object.keys(process.env)) delete process.env[name];
      Object.assign(process.env, originalEnv);
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
      if (originalNativeWindowsImplementation) {
        vi.mocked(isNativeWindowsShell).mockImplementation(originalNativeWindowsImplementation);
      } else {
        vi.mocked(isNativeWindowsShell).mockReset();
      }
    }
  });

  it('does not unset NoDefaultCurrentDirectoryInExePath on Windows when the session env has it and the process does not', () => {
    const originalPlatform = process.platform;
    const originalEnv = { ...process.env };
    const originalNativeWindowsImplementation = vi.mocked(isNativeWindowsShell).getMockImplementation();
    try {
      for (const name of Object.keys(process.env)) delete process.env[name];
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      vi.mocked(isNativeWindowsShell).mockReturnValue(true);
      vi.mocked(tmuxExec).mockImplementation((args: string[]) => (
        args.join(' ') === 'show-environment -g' ? 'NoDefaultCurrentDirectoryInExePath=1\n' : ''
      ));

      // cmd.exe /d /s /c wrapping doubles the inner quotes; undo that before matching the set clauses.
      const command = buildTmuxClaudeCommand([]).replace(/""/g, '"');

      expect(command).toContain('set "NoDefaultCurrentDirectoryInExePath=1" &&');
      expect(command).not.toContain('set "NoDefaultCurrentDirectoryInExePath=" & ');
    } finally {
      vi.mocked(tmuxExec).mockReset();
      for (const name of Object.keys(process.env)) delete process.env[name];
      Object.assign(process.env, originalEnv);
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
      if (originalNativeWindowsImplementation) vi.mocked(isNativeWindowsShell).mockImplementation(originalNativeWindowsImplementation);
      else vi.mocked(isNativeWindowsShell).mockReturnValue(false);
    }
  });

  it('sets NoDefaultCurrentDirectoryInExePath=1 in the Windows launch command before where claude check', () => {
    const originalPlatform = process.platform;
    const originalEnv = { ...process.env };
    const originalNativeWindowsImplementation = vi.mocked(isNativeWindowsShell).getMockImplementation();

    try {
      for (const name of Object.keys(process.env)) delete process.env[name];
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      vi.mocked(isNativeWindowsShell).mockReturnValue(true);

      const command = buildTmuxClaudeCommand([]);
      const shellCommandMarker = '/c "';
      const shellCommandIndex = command.indexOf(shellCommandMarker);
      expect(shellCommandIndex).toBeGreaterThanOrEqual(0);
      const nativeCommand = command
        .slice(shellCommandIndex + shellCommandMarker.length, -1)
        .replace(/""/g, '"');

      // Security requirement: NoDefaultCurrentDirectoryInExePath=1 must be set
      // BEFORE the 'where claude' check to prevent execution of planted executables
      expect(nativeCommand).toMatch(/set "NoDefaultCurrentDirectoryInExePath=1" && (?:set "[^"=]+=" & )*\(where claude/);

      // Verify it appears at the start of the command
      expect(nativeCommand).toMatch(/^set "NoDefaultCurrentDirectoryInExePath=1" &&/);
    } finally {
      for (const name of Object.keys(process.env)) delete process.env[name];
      Object.assign(process.env, originalEnv);
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
      if (originalNativeWindowsImplementation) {
        vi.mocked(isNativeWindowsShell).mockImplementation(originalNativeWindowsImplementation);
      } else {
        vi.mocked(isNativeWindowsShell).mockReset();
      }
    }
  });
});

// ---------------------------------------------------------------------------
// extractTelegramFlag
// ---------------------------------------------------------------------------
describe('extractTelegramFlag', () => {
  it('returns telegramEnabled=undefined when --telegram flag is not present', () => {
    const result = extractTelegramFlag(['--madmax']);
    expect(result.telegramEnabled).toBeUndefined();
    expect(result.remainingArgs).toEqual(['--madmax']);
  });

  it('enables telegram with bare --telegram flag', () => {
    const result = extractTelegramFlag(['--telegram']);
    expect(result.telegramEnabled).toBe(true);
    expect(result.remainingArgs).toEqual([]);
  });

  it('enables telegram with --telegram=true', () => {
    const result = extractTelegramFlag(['--telegram=true']);
    expect(result.telegramEnabled).toBe(true);
    expect(result.remainingArgs).toEqual([]);
  });

  it('disables telegram with --telegram=false', () => {
    const result = extractTelegramFlag(['--telegram=false']);
    expect(result.telegramEnabled).toBe(false);
    expect(result.remainingArgs).toEqual([]);
  });

  it('enables telegram with --telegram=1', () => {
    const result = extractTelegramFlag(['--telegram=1']);
    expect(result.telegramEnabled).toBe(true);
    expect(result.remainingArgs).toEqual([]);
  });

  it('disables telegram with --telegram=0', () => {
    const result = extractTelegramFlag(['--telegram=0']);
    expect(result.telegramEnabled).toBe(false);
    expect(result.remainingArgs).toEqual([]);
  });

  it('strips --telegram from remainingArgs', () => {
    const result = extractTelegramFlag(['--madmax', '--telegram', '--print']);
    expect(result.telegramEnabled).toBe(true);
    expect(result.remainingArgs).toEqual(['--madmax', '--print']);
  });

  it('bare --telegram does NOT consume the next positional arg', () => {
    const result = extractTelegramFlag(['--telegram', 'myfile.txt']);
    expect(result.telegramEnabled).toBe(true);
    expect(result.remainingArgs).toEqual(['myfile.txt']);
  });

  it('returns telegramEnabled=undefined for empty args', () => {
    const result = extractTelegramFlag([]);
    expect(result.telegramEnabled).toBeUndefined();
    expect(result.remainingArgs).toEqual([]);
  });

  it('handles multiple flags: extracts --telegram and preserves --discord and positional args', () => {
    const result = extractTelegramFlag(['--telegram', '--discord', 'file.txt']);
    expect(result.telegramEnabled).toBe(true);
    expect(result.remainingArgs).toEqual(['--discord', 'file.txt']);
  });
});

// ---------------------------------------------------------------------------
// extractDiscordFlag
// ---------------------------------------------------------------------------
describe('extractDiscordFlag', () => {
  it('returns discordEnabled=undefined when --discord flag is not present', () => {
    const result = extractDiscordFlag(['--madmax']);
    expect(result.discordEnabled).toBeUndefined();
    expect(result.remainingArgs).toEqual(['--madmax']);
  });

  it('enables discord with bare --discord flag', () => {
    const result = extractDiscordFlag(['--discord']);
    expect(result.discordEnabled).toBe(true);
    expect(result.remainingArgs).toEqual([]);
  });

  it('enables discord with --discord=true', () => {
    const result = extractDiscordFlag(['--discord=true']);
    expect(result.discordEnabled).toBe(true);
    expect(result.remainingArgs).toEqual([]);
  });

  it('disables discord with --discord=false', () => {
    const result = extractDiscordFlag(['--discord=false']);
    expect(result.discordEnabled).toBe(false);
    expect(result.remainingArgs).toEqual([]);
  });

  it('enables discord with --discord=1', () => {
    const result = extractDiscordFlag(['--discord=1']);
    expect(result.discordEnabled).toBe(true);
    expect(result.remainingArgs).toEqual([]);
  });

  it('disables discord with --discord=0', () => {
    const result = extractDiscordFlag(['--discord=0']);
    expect(result.discordEnabled).toBe(false);
    expect(result.remainingArgs).toEqual([]);
  });

  it('strips --discord from remainingArgs', () => {
    const result = extractDiscordFlag(['--madmax', '--discord', '--print']);
    expect(result.discordEnabled).toBe(true);
    expect(result.remainingArgs).toEqual(['--madmax', '--print']);
  });

  it('bare --discord does NOT consume the next positional arg', () => {
    const result = extractDiscordFlag(['--discord', 'myfile.txt']);
    expect(result.discordEnabled).toBe(true);
    expect(result.remainingArgs).toEqual(['myfile.txt']);
  });

  it('returns discordEnabled=undefined for empty args', () => {
    const result = extractDiscordFlag([]);
    expect(result.discordEnabled).toBeUndefined();
    expect(result.remainingArgs).toEqual([]);
  });

  it('handles multiple flags: extracts --discord and preserves --telegram and positional args', () => {
    const result = extractDiscordFlag(['--telegram', '--discord', 'file.txt']);
    expect(result.discordEnabled).toBe(true);
    expect(result.remainingArgs).toEqual(['--telegram', 'file.txt']);
  });
});

// ---------------------------------------------------------------------------
// extractOpenClawFlag
// ---------------------------------------------------------------------------
describe('extractOpenClawFlag', () => {
  it('returns openclawEnabled=undefined with no --openclaw flag', () => {
    const result = extractOpenClawFlag(['--madmax']);
    expect(result.openclawEnabled).toBeUndefined();
    expect(result.remainingArgs).toEqual(['--madmax']);
  });

  it('enables openclaw with bare --openclaw flag', () => {
    const result = extractOpenClawFlag(['--openclaw']);
    expect(result.openclawEnabled).toBe(true);
    expect(result.remainingArgs).toEqual([]);
  });

  it('strips --openclaw from remainingArgs', () => {
    const result = extractOpenClawFlag(['--madmax', '--openclaw', '--print']);
    expect(result.openclawEnabled).toBe(true);
    expect(result.remainingArgs).toEqual(['--madmax', '--print']);
  });

  it('bare --openclaw does NOT consume the next positional arg', () => {
    const result = extractOpenClawFlag(['--openclaw', 'myfile.txt']);
    expect(result.openclawEnabled).toBe(true);
    // myfile.txt must remain as a positional arg
    expect(result.remainingArgs).toEqual(['myfile.txt']);
  });

  it('enables openclaw with --openclaw=true', () => {
    const result = extractOpenClawFlag(['--openclaw=true']);
    expect(result.openclawEnabled).toBe(true);
    expect(result.remainingArgs).toEqual([]);
  });

  it('enables openclaw with --openclaw=1', () => {
    const result = extractOpenClawFlag(['--openclaw=1']);
    expect(result.openclawEnabled).toBe(true);
    expect(result.remainingArgs).toEqual([]);
  });

  it('disables openclaw with --openclaw=false', () => {
    const result = extractOpenClawFlag(['--openclaw=false']);
    expect(result.openclawEnabled).toBe(false);
    expect(result.remainingArgs).toEqual([]);
  });

  it('disables openclaw with --openclaw=0', () => {
    const result = extractOpenClawFlag(['--openclaw=0']);
    expect(result.openclawEnabled).toBe(false);
    expect(result.remainingArgs).toEqual([]);
  });

  it('handles --openclaw=FALSE (case insensitive)', () => {
    const result = extractOpenClawFlag(['--openclaw=FALSE']);
    expect(result.openclawEnabled).toBe(false);
  });

  it('returns openclawEnabled=undefined for empty args', () => {
    const result = extractOpenClawFlag([]);
    expect(result.openclawEnabled).toBeUndefined();
    expect(result.remainingArgs).toEqual([]);
  });

  it('handles multiple flags correctly', () => {
    const result = extractOpenClawFlag(['--madmax', '--openclaw', '--print', 'myfile.txt']);
    expect(result.openclawEnabled).toBe(true);
    expect(result.remainingArgs).toEqual(['--madmax', '--print', 'myfile.txt']);
  });
});

// ---------------------------------------------------------------------------
// extractSlackFlag
// ---------------------------------------------------------------------------
describe('extractSlackFlag', () => {
  it('returns slackEnabled=undefined when --slack flag is not present', () => {
    const result = extractSlackFlag(['--madmax']);
    expect(result.slackEnabled).toBeUndefined();
    expect(result.remainingArgs).toEqual(['--madmax']);
  });

  it('enables slack with bare --slack flag', () => {
    const result = extractSlackFlag(['--slack']);
    expect(result.slackEnabled).toBe(true);
    expect(result.remainingArgs).toEqual([]);
  });

  it('enables slack with --slack=true', () => {
    const result = extractSlackFlag(['--slack=true']);
    expect(result.slackEnabled).toBe(true);
  });

  it('disables slack with --slack=false', () => {
    const result = extractSlackFlag(['--slack=false']);
    expect(result.slackEnabled).toBe(false);
  });

  it('enables slack with --slack=1', () => {
    const result = extractSlackFlag(['--slack=1']);
    expect(result.slackEnabled).toBe(true);
  });

  it('disables slack with --slack=0', () => {
    const result = extractSlackFlag(['--slack=0']);
    expect(result.slackEnabled).toBe(false);
  });

  it('strips --slack from remainingArgs', () => {
    const result = extractSlackFlag(['--madmax', '--slack', '--print']);
    expect(result.slackEnabled).toBe(true);
    expect(result.remainingArgs).toEqual(['--madmax', '--print']);
  });

  it('bare --slack does NOT consume the next positional arg', () => {
    const result = extractSlackFlag(['--slack', 'myfile.txt']);
    expect(result.slackEnabled).toBe(true);
    expect(result.remainingArgs).toEqual(['myfile.txt']);
  });

  it('returns slackEnabled=undefined for empty args', () => {
    const result = extractSlackFlag([]);
    expect(result.slackEnabled).toBeUndefined();
    expect(result.remainingArgs).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// extractWebhookFlag
// ---------------------------------------------------------------------------
describe('extractWebhookFlag', () => {
  it('returns webhookEnabled=undefined when --webhook flag is not present', () => {
    const result = extractWebhookFlag(['--madmax']);
    expect(result.webhookEnabled).toBeUndefined();
    expect(result.remainingArgs).toEqual(['--madmax']);
  });

  it('enables webhook with bare --webhook flag', () => {
    const result = extractWebhookFlag(['--webhook']);
    expect(result.webhookEnabled).toBe(true);
    expect(result.remainingArgs).toEqual([]);
  });

  it('enables webhook with --webhook=true', () => {
    const result = extractWebhookFlag(['--webhook=true']);
    expect(result.webhookEnabled).toBe(true);
  });

  it('disables webhook with --webhook=false', () => {
    const result = extractWebhookFlag(['--webhook=false']);
    expect(result.webhookEnabled).toBe(false);
  });

  it('enables webhook with --webhook=1', () => {
    const result = extractWebhookFlag(['--webhook=1']);
    expect(result.webhookEnabled).toBe(true);
  });

  it('disables webhook with --webhook=0', () => {
    const result = extractWebhookFlag(['--webhook=0']);
    expect(result.webhookEnabled).toBe(false);
  });

  it('strips --webhook from remainingArgs', () => {
    const result = extractWebhookFlag(['--madmax', '--webhook', '--print']);
    expect(result.webhookEnabled).toBe(true);
    expect(result.remainingArgs).toEqual(['--madmax', '--print']);
  });

  it('bare --webhook does NOT consume the next positional arg', () => {
    const result = extractWebhookFlag(['--webhook', 'myfile.txt']);
    expect(result.webhookEnabled).toBe(true);
    expect(result.remainingArgs).toEqual(['myfile.txt']);
  });

  it('returns webhookEnabled=undefined for empty args', () => {
    const result = extractWebhookFlag([]);
    expect(result.webhookEnabled).toBeUndefined();
    expect(result.remainingArgs).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// launchCommand — env var propagation (Issue: --flag=false must override inherited env)
// ---------------------------------------------------------------------------
describe('launchCommand — env var propagation', () => {
  let processExitSpy: ReturnType<typeof vi.spyOn>;

  // Save original env values to restore after each test
  const envKeys = ['OMC_NOTIFY', 'OMC_OPENCLAW', 'OMC_TELEGRAM', 'OMC_DISCORD', 'OMC_SLACK', 'OMC_WEBHOOK', 'CLAUDECODE'] as const;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    vi.resetAllMocks();
    processExitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    // Save and clear env
    for (const key of envKeys) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    // Mock execFileSync to prevent actual claude launch
    (execFileSync as ReturnType<typeof vi.fn>).mockReturnValue(Buffer.from(''));
    (resolveLaunchPolicy as ReturnType<typeof vi.fn>).mockReturnValue('direct');
  });

  afterEach(() => {
    processExitSpy.mockRestore();
    // Restore env
    for (const key of envKeys) {
      if (savedEnv[key] !== undefined) {
        process.env[key] = savedEnv[key];
      } else {
        delete process.env[key];
      }
    }
  });

  it('bare --telegram sets OMC_TELEGRAM to 1', async () => {
    await launchCommand(['--telegram']);
    expect(process.env.OMC_TELEGRAM).toBe('1');
  });

  it('bare --discord sets OMC_DISCORD to 1', async () => {
    await launchCommand(['--discord']);
    expect(process.env.OMC_DISCORD).toBe('1');
  });

  it('bare --slack sets OMC_SLACK to 1', async () => {
    await launchCommand(['--slack']);
    expect(process.env.OMC_SLACK).toBe('1');
  });

  it('bare --webhook sets OMC_WEBHOOK to 1', async () => {
    await launchCommand(['--webhook']);
    expect(process.env.OMC_WEBHOOK).toBe('1');
  });

  it('bare --openclaw sets OMC_OPENCLAW to 1', async () => {
    await launchCommand(['--openclaw']);
    expect(process.env.OMC_OPENCLAW).toBe('1');
  });

  it('--telegram=false overrides inherited OMC_TELEGRAM=1', async () => {
    process.env.OMC_TELEGRAM = '1';
    await launchCommand(['--telegram=false']);
    expect(process.env.OMC_TELEGRAM).toBe('0');
  });

  it('--discord=false overrides inherited OMC_DISCORD=1', async () => {
    process.env.OMC_DISCORD = '1';
    await launchCommand(['--discord=false']);
    expect(process.env.OMC_DISCORD).toBe('0');
  });

  it('--slack=false overrides inherited OMC_SLACK=1', async () => {
    process.env.OMC_SLACK = '1';
    await launchCommand(['--slack=false']);
    expect(process.env.OMC_SLACK).toBe('0');
  });

  it('--webhook=false overrides inherited OMC_WEBHOOK=1', async () => {
    process.env.OMC_WEBHOOK = '1';
    await launchCommand(['--webhook=false']);
    expect(process.env.OMC_WEBHOOK).toBe('0');
  });

  it('--openclaw=false overrides inherited OMC_OPENCLAW=1', async () => {
    process.env.OMC_OPENCLAW = '1';
    await launchCommand(['--openclaw=false']);
    expect(process.env.OMC_OPENCLAW).toBe('0');
  });

  it('--telegram=0 overrides inherited OMC_TELEGRAM=1', async () => {
    process.env.OMC_TELEGRAM = '1';
    await launchCommand(['--telegram=0']);
    expect(process.env.OMC_TELEGRAM).toBe('0');
  });

  it('preserves inherited platform env vars when no platform flags are passed', async () => {
    process.env.OMC_TELEGRAM = '1';
    process.env.OMC_DISCORD = '1';
    process.env.OMC_SLACK = '1';
    process.env.OMC_WEBHOOK = '1';

    await launchCommand(['--print']);

    expect(process.env.OMC_TELEGRAM).toBe('1');
    expect(process.env.OMC_DISCORD).toBe('1');
    expect(process.env.OMC_SLACK).toBe('1');
    expect(process.env.OMC_WEBHOOK).toBe('1');
  });

  it('OMC flags are stripped from args passed to Claude', async () => {
    await launchCommand(['--telegram', '--discord', '--slack', '--webhook', '--openclaw', '--print']);

    const calls = vi.mocked(execFileSync).mock.calls;
    const claudeCall = calls.find(([cmd]) => cmd === 'claude');
    expect(claudeCall).toBeDefined();
    const claudeArgs = claudeCall![1] as string[];
    expect(claudeArgs).not.toContain('--telegram');
    expect(claudeArgs).not.toContain('--discord');
    expect(claudeArgs).not.toContain('--slack');
    expect(claudeArgs).not.toContain('--webhook');
    expect(claudeArgs).not.toContain('--openclaw');
    expect(claudeArgs).toContain('--print');
  });
});

describe('prepareOmcLaunchConfigDir / launchCommand OMC companion loading', () => {
  const originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
  const originalClaudeMcpConfigPath = process.env.CLAUDE_MCP_CONFIG_PATH;
  const originalHome = process.env.HOME;
  const originalUserProfile = process.env.USERPROFILE;
  let tempRoot: string | null = null;

  const originalClaudecode = process.env.CLAUDECODE;

  beforeEach(() => {
    vi.resetAllMocks();
    delete process.env.CLAUDECODE;
    delete process.env.CLAUDE_MCP_CONFIG_PATH;
    tempRoot = mkdtempSync(join(tmpdir(), 'omc-launch-profile-'));
    // homedir() reads USERPROFILE on Windows and HOME elsewhere.
    process.env.HOME = join(tempRoot, 'home');
    process.env.USERPROFILE = join(tempRoot, 'home');
    (execFileSync as ReturnType<typeof vi.fn>).mockReturnValue(Buffer.from(''));
    (resolveLaunchPolicy as ReturnType<typeof vi.fn>).mockReturnValue('direct');
    // Clear CLAUDECODE to avoid "already inside CC session" exit
    delete process.env.CLAUDECODE;
  });

  afterEach(() => {
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
      tempRoot = null;
    }
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    if (originalUserProfile === undefined) {
      delete process.env.USERPROFILE;
    } else {
      process.env.USERPROFILE = originalUserProfile;
    }
    if (originalClaudeConfigDir === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR;
    } else {
      process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
    }
    if (originalClaudeMcpConfigPath === undefined) {
      delete process.env.CLAUDE_MCP_CONFIG_PATH;
    } else {
      process.env.CLAUDE_MCP_CONFIG_PATH = originalClaudeMcpConfigPath;
    }
    if (originalClaudecode === undefined) {
      delete process.env.CLAUDECODE;
    } else {
      process.env.CLAUDECODE = originalClaudecode;
    }
  });

  it('uses a runtime launch profile when a preserved CLAUDE-omc.md companion exists', async () => {
    const configDir = join(tempRoot!, '.claude');
    mkdirSync(join(configDir, 'skills'), { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE.md'), '# User base config\n');
    writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC companion\n<!-- OMC:END -->\n');
    writeFileSync(join(configDir, 'settings.json'), '{"hooks":{}}');

    process.env.CLAUDE_CONFIG_DIR = configDir;

    await launchCommand(['--print']);

    const runtimeDir = join(configDir, '.omc-launch');
    expect(process.env.CLAUDE_CONFIG_DIR).toBe(runtimeDir);
    expect(existsSync(join(runtimeDir, 'CLAUDE.md'))).toBe(true);
    expect(readFileSync(join(runtimeDir, 'CLAUDE.md'), 'utf-8')).toContain('# OMC companion');
    expect(readFileSync(join(configDir, 'CLAUDE.md'), 'utf-8')).toBe('# User base config\n');
    expect(existsSync(join(runtimeDir, 'settings.json'))).toBe(true);
  });

  it('repairs retired team MCP entries in the runtime settings copy', () => {
    const configDir = join(tempRoot!, '.claude');
    mkdirSync(join(configDir, 'skills'), { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC companion\n<!-- OMC:END -->\n');
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({
      theme: 'dark',
      mcpServers: {
        team: {
          command: 'node',
          args: ['${CLAUDE_PLUGIN_ROOT}/bridge/team-mcp.cjs'],
        },
        exa: {
          command: 'node',
          args: ['${CLAUDE_PLUGIN_ROOT}/bridge/mcp-server.cjs'],
        },
      },
    }, null, 2));

    const runtimeDir = prepareOmcLaunchConfigDir(configDir);
    const runtimeSettings = JSON.parse(readFileSync(join(runtimeDir, 'settings.json'), 'utf-8')) as {
      theme?: string;
      mcpServers?: Record<string, unknown>;
    };

    expect(runtimeSettings.theme).toBe('dark');
    expect(runtimeSettings.mcpServers).toBeDefined();
    expect(runtimeSettings.mcpServers?.team).toBeUndefined();
    expect(runtimeSettings.mcpServers?.exa).toBeDefined();
  });

  it('mirrors keybindings.json, rules/, and themes/ into the runtime config dir', () => {
    const configDir = join(tempRoot!, '.claude');
    mkdirSync(join(configDir, 'rules'), { recursive: true });
    mkdirSync(join(configDir, 'themes'), { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');
    writeFileSync(join(configDir, 'keybindings.json'), '{"bindings":[]}');
    writeFileSync(join(configDir, 'rules', 'my-rule.md'), '# Rule');
    writeFileSync(join(configDir, 'themes', 'custom-theme.json'), '{"name":"custom"}');

    const runtimeDir = prepareOmcLaunchConfigDir(configDir);
    expect(runtimeDir).not.toBe(configDir);
    expect(existsSync(join(runtimeDir, 'keybindings.json'))).toBe(true);
    expect(existsSync(join(runtimeDir, 'rules'))).toBe(true);
    expect(existsSync(join(runtimeDir, 'themes'))).toBe(true);
    expect(readFileSync(join(runtimeDir, 'themes', 'custom-theme.json'), 'utf-8')).toBe('{"name":"custom"}');
  });

  it('mirrors Linux credential file as a symlink without copying credential content', () => {
    const configDir = join(tempRoot!, '.claude');
    mkdirSync(configDir, { recursive: true });
    const credentialsPath = join(configDir, '.credentials.json');
    const credentialContent = '{"accessToken":"test-only-token"}';
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');
    writeFileSync(credentialsPath, credentialContent);

    try {
      const runtimeDir = prepareOmcLaunchConfigDir(configDir);
      const runtimeCredentialsPath = join(runtimeDir, '.credentials.json');

      expect(existsSync(runtimeCredentialsPath)).toBe(true);
      expect(lstatSync(runtimeCredentialsPath).isSymbolicLink()).toBe(true);
      expect(readlinkSync(runtimeCredentialsPath)).toBe(credentialsPath);
      const consoleOutput = [...logSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls].flat().join('\n');
      expect(consoleOutput).not.toContain(credentialContent);
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('does not copy credential content when credential symlink creation fails', async () => {
    vi.resetModules();
    const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const copyFileSyncSpy = vi.fn(actualFs.copyFileSync);
    vi.doMock('fs', () => ({
      ...actualFs,
      copyFileSync: copyFileSyncSpy,
      symlinkSync: vi.fn(() => {
        throw new Error('symlink unavailable');
      }),
      linkSync: vi.fn(() => {
        throw new Error('hardlink unavailable');
      }),
    }));

    try {
      const { prepareOmcLaunchConfigDir: prepareWithFailedSymlink } = await import('../launch.js');
      const configDir = join(tempRoot!, '.claude');
      mkdirSync(configDir, { recursive: true });
      const credentialsPath = join(configDir, '.credentials.json');
      writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');
      writeFileSync(credentialsPath, JSON.stringify({ accessToken: 'test-only-token', expiresAt: 1000 }));

      expect(() => prepareWithFailedSymlink(configDir)).toThrow(
        /Unable to mirror Claude credentials without copying credential content/,
      );
      expect(copyFileSyncSpy).not.toHaveBeenCalledWith(credentialsPath, expect.stringContaining('.credentials.json'));
    } finally {
      vi.doUnmock('fs');
      vi.resetModules();
    }
  });

  it.skipIf(process.platform === 'win32')('falls back to a hard link when credential symlink creation fails and remains reconcilable', async () => {
    vi.resetModules();
    const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    vi.doMock('fs', () => ({
      ...actualFs,
      symlinkSync: vi.fn(() => {
        throw new Error('symlink unavailable');
      }),
    }));

    try {
      const { prepareOmcLaunchConfigDir: prepareWithFailedSymlink } = await import('../launch.js');
      const configDir = join(tempRoot!, '.claude');
      mkdirSync(configDir, { recursive: true });
      writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');
      writeFileSync(join(configDir, '.claude.json'), JSON.stringify({
        oauthAccount: { accountUuid: 'same-account' },
      }));
      const credentialsPath = join(configDir, '.credentials.json');
      writeFileSync(credentialsPath, JSON.stringify({
        claudeAiOauth: { accessToken: 'base-token', expiresAt: 100 },
      }));

      const runtimeDir = prepareWithFailedSymlink(configDir);
      const runtimeCredentialsPath = join(runtimeDir, '.credentials.json');
      expect(lstatSync(runtimeCredentialsPath).isSymbolicLink()).toBe(false);
      expect(statSync(runtimeCredentialsPath).ino).toBe(statSync(credentialsPath).ino);

      rmSync(runtimeCredentialsPath, { force: true });
      writeFileSync(join(runtimeDir, '.claude.json'), JSON.stringify({
        oauthAccount: { accountUuid: 'same-account' },
      }));
      writeFileSync(runtimeCredentialsPath, JSON.stringify({
        claudeAiOauth: { accessToken: 'runtime-token', expiresAt: 200 },
      }));

      const rebuiltRuntimeDir = prepareWithFailedSymlink(configDir);
      const baseCredentials = JSON.parse(readFileSync(credentialsPath, 'utf-8')) as Record<string, unknown>;
      expect((baseCredentials.claudeAiOauth as Record<string, unknown>).accessToken).toBe('runtime-token');
      expect(lstatSync(join(rebuiltRuntimeDir, '.credentials.json')).isSymbolicLink()).toBe(false);
      expect(statSync(join(rebuiltRuntimeDir, '.credentials.json')).ino).toBe(statSync(credentialsPath).ino);
    } finally {
      vi.doUnmock('fs');
      vi.resetModules();
    }
  });

  it('preserves runtime .claude.json across runtime config dir rebuilds', () => {
    const configDir = join(tempRoot!, '.claude');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');

    const runtimeDir = prepareOmcLaunchConfigDir(configDir);
    writeFileSync(join(runtimeDir, '.claude.json'), '{"session":"keep-me"}');

    const rebuiltRuntimeDir = prepareOmcLaunchConfigDir(configDir);

    expect(rebuiltRuntimeDir).toBe(runtimeDir);
    expect(readFileSync(join(rebuiltRuntimeDir, '.claude.json'), 'utf-8')).toBe('{"session":"keep-me"}');
  });

  it('seeds missing runtime .claude.json mcpServers from source .claude.json', () => {
    // The default layout: ~/.claude keeps its MCP servers in ~/.claude.json.
    const homeDir = join(tempRoot!, 'home');
    const configDir = join(homeDir, '.claude');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');
    writeFileSync(join(homeDir, '.claude.json'), JSON.stringify({
      mcpServers: {
        github: { command: 'node', args: ['github-mcp.js'] },
      },
      sourceOnly: true,
    }, null, 2));

    const runtimeDir = prepareOmcLaunchConfigDir(configDir);
    const runtimeClaudeJson = JSON.parse(readFileSync(join(runtimeDir, '.claude.json'), 'utf-8')) as Record<string, unknown>;

    expect(runtimeClaudeJson).toEqual({
      mcpServers: {
        github: { command: 'node', args: ['github-mcp.js'] },
      },
    });
  });

  it('seeds runtime mcpServers from the .claude.json inside a CLAUDE_CONFIG_DIR profile, not ~/.claude.json', () => {
    const homeDir = join(tempRoot!, 'home');
    const profileDir = join(homeDir, '.claude-work');
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(join(profileDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');
    // ~/.claude.json belongs to the default profile. With CLAUDE_CONFIG_DIR set,
    // Claude Code reads the profile's own .claude.json, and omc setup syncs the
    // MCP registry into it.
    writeFileSync(join(homeDir, '.claude.json'), JSON.stringify({
      mcpServers: {
        'personal-notes': { command: 'node', args: ['personal-notes.js'] },
      },
    }, null, 2));
    writeFileSync(join(profileDir, '.claude.json'), JSON.stringify({
      mcpServers: {
        'work-docs': { command: 'node', args: ['work-docs.js'] },
      },
    }, null, 2));
    process.env.CLAUDE_CONFIG_DIR = profileDir;

    // No argument: the config dir comes from CLAUDE_CONFIG_DIR, as in launchCommand.
    const runtimeDir = prepareOmcLaunchConfigDir();
    const runtimeClaudeJson = JSON.parse(readFileSync(join(runtimeDir, '.claude.json'), 'utf-8')) as Record<string, unknown>;

    expect(runtimeDir).toBe(join(profileDir, '.omc-launch'));
    expect(runtimeClaudeJson.mcpServers).toEqual({
      'work-docs': { command: 'node', args: ['work-docs.js'] },
    });
  });

  it('seeds runtime mcpServers from the profile .claude.json when no .claude.json sits beside the profile', () => {
    const profileDir = join(tempRoot!, 'profiles', 'work');
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(join(profileDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');
    writeFileSync(join(profileDir, '.claude.json'), JSON.stringify({
      mcpServers: {
        'work-docs': { command: 'node', args: ['work-docs.js'] },
      },
    }, null, 2));

    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    const runtimeClaudeJson = JSON.parse(readFileSync(join(runtimeDir, '.claude.json'), 'utf-8')) as Record<string, unknown>;

    expect(existsSync(join(tempRoot!, 'profiles', '.claude.json'))).toBe(false);
    expect(runtimeClaudeJson).toEqual({
      mcpServers: {
        'work-docs': { command: 'node', args: ['work-docs.js'] },
      },
    });
  });

  it('seeds runtime mcpServers from CLAUDE_MCP_CONFIG_PATH, the file omc setup syncs into, when it is set', () => {
    const profilesDir = join(tempRoot!, 'profiles');
    const profileDir = join(profilesDir, 'work');
    // Here the file next to the profile, which OMC used before it followed CLAUDE_CONFIG_DIR.
    const mcpConfigPath = join(profilesDir, '.claude.json');
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(join(profileDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');
    writeFileSync(join(profileDir, '.claude.json'), JSON.stringify({
      mcpServers: {
        'work-docs': { command: 'node', args: ['work-docs.js'] },
      },
    }, null, 2));
    writeFileSync(mcpConfigPath, JSON.stringify({
      mcpServers: {
        'team-docs': { command: 'node', args: ['team-docs.js'] },
      },
    }, null, 2));
    process.env.CLAUDE_CONFIG_DIR = profileDir;
    process.env.CLAUDE_MCP_CONFIG_PATH = mcpConfigPath;

    const runtimeDir = prepareOmcLaunchConfigDir();
    const runtimeClaudeJson = JSON.parse(readFileSync(join(runtimeDir, '.claude.json'), 'utf-8')) as Record<string, unknown>;

    expect(runtimeClaudeJson.mcpServers).toEqual({
      'team-docs': { command: 'node', args: ['team-docs.js'] },
    });
  });

  it('seeds only runtime mcpServers from CLAUDE_MCP_CONFIG_PATH for the default ~/.claude', () => {
    const homeDir = join(tempRoot!, 'home');
    const configDir = join(homeDir, '.claude');
    const mcpConfigPath = join(tempRoot!, 'custom', 'claude-mcp.json');
    mkdirSync(configDir, { recursive: true });
    mkdirSync(dirname(mcpConfigPath), { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');
    writeFileSync(join(homeDir, '.claude.json'), JSON.stringify({
      hasCompletedOnboarding: true,
      mcpServers: {
        github: { command: 'node', args: ['github-mcp.js'] },
      },
    }, null, 2));
    writeFileSync(mcpConfigPath, JSON.stringify({
      mcpServers: {
        'team-docs': { command: 'node', args: ['team-docs.js'] },
      },
    }, null, 2));
    process.env.CLAUDE_MCP_CONFIG_PATH = mcpConfigPath;

    const runtimeDir = prepareOmcLaunchConfigDir(configDir);
    const runtimeClaudeJson = JSON.parse(readFileSync(join(runtimeDir, '.claude.json'), 'utf-8')) as Record<string, unknown>;

    // Onboarding state still comes from ~/.claude.json.
    expect(runtimeClaudeJson).toEqual({
      hasCompletedOnboarding: true,
      mcpServers: {
        'team-docs': { command: 'node', args: ['team-docs.js'] },
      },
    });
  });

  it('refreshes runtime mcpServers from source while preserving runtime metadata', () => {
    const homeDir = join(tempRoot!, 'home');
    const configDir = join(homeDir, '.claude');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');
    writeFileSync(join(homeDir, '.claude.json'), JSON.stringify({
      mcpServers: {
        exa: { command: 'node', args: ['old-exa.js'] },
      },
    }, null, 2));

    const runtimeDir = prepareOmcLaunchConfigDir(configDir);
    writeFileSync(join(runtimeDir, '.claude.json'), JSON.stringify({
      session: 'keep-me',
      projects: { '/repo': { history: ['keep'] } },
      mcpServers: {
        exa: { command: 'node', args: ['stale-exa.js'] },
      },
    }, null, 2));
    writeFileSync(join(homeDir, '.claude.json'), JSON.stringify({
      mcpServers: {
        exa: { command: 'node', args: ['new-exa.js'] },
        playwright: { command: 'npx', args: ['@playwright/mcp'] },
      },
      sourceOnly: 'not copied',
    }, null, 2));

    const rebuiltRuntimeDir = prepareOmcLaunchConfigDir(configDir);
    const runtimeClaudeJson = JSON.parse(readFileSync(join(rebuiltRuntimeDir, '.claude.json'), 'utf-8')) as Record<string, unknown>;

    expect(runtimeClaudeJson).toEqual({
      session: 'keep-me',
      projects: { '/repo': { history: ['keep'] } },
      mcpServers: {
        exa: { command: 'node', args: ['new-exa.js'] },
        playwright: { command: 'npx', args: ['@playwright/mcp'] },
      },
    });
  });

  it('seeds onboarding completion and version from source .claude.json', () => {
    const configDir = join(tempRoot!, '.claude');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');
    writeFileSync(join(configDir, '.claude.json'), JSON.stringify({
      hasCompletedOnboarding: true,
      lastOnboardingVersion: '2.1',
    }));

    const runtimeDir = prepareOmcLaunchConfigDir(configDir);
    const runtimeClaudeJson = JSON.parse(readFileSync(join(runtimeDir, '.claude.json'), 'utf-8')) as Record<string, unknown>;

    expect(runtimeClaudeJson.hasCompletedOnboarding).toBe(true);
    expect(runtimeClaudeJson.lastOnboardingVersion).toBe('2.1');
  });

  it('inherits onboarding without mcpServers while preserving runtime session and projects', () => {
    const configDir = join(tempRoot!, '.claude');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');
    writeFileSync(join(configDir, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true }));

    const runtimeDir = prepareOmcLaunchConfigDir(configDir);
    writeFileSync(join(runtimeDir, '.claude.json'), JSON.stringify({
      session: 'keep-session',
      projects: { '/repo': { history: ['keep-project'] } },
    }));

    const rebuiltRuntimeDir = prepareOmcLaunchConfigDir(configDir);
    const runtimeClaudeJson = JSON.parse(readFileSync(join(rebuiltRuntimeDir, '.claude.json'), 'utf-8')) as Record<string, unknown>;

    expect(runtimeClaudeJson.hasCompletedOnboarding).toBe(true);
    expect(runtimeClaudeJson.session).toBe('keep-session');
    expect(runtimeClaudeJson.projects).toEqual({ '/repo': { history: ['keep-project'] } });
    expect(runtimeClaudeJson.mcpServers).toBeUndefined();
  });

  it('replaces mismatched oauthAccount and deletes it when source removes the account', () => {
    const configDir = join(tempRoot!, '.claude');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');
    const sourceClaudeJsonPath = join(configDir, '.claude.json');
    writeFileSync(sourceClaudeJsonPath, JSON.stringify({ oauthAccount: { accountUuid: 'source-account' } }));

    const runtimeDir = prepareOmcLaunchConfigDir(configDir);
    writeFileSync(join(runtimeDir, '.claude.json'), JSON.stringify({
      session: 'keep-session',
      oauthAccount: { accountUuid: 'runtime-account' },
    }));

    let runtimeClaudeJson = JSON.parse(readFileSync(join(prepareOmcLaunchConfigDir(configDir), '.claude.json'), 'utf-8')) as Record<string, unknown>;
    expect(runtimeClaudeJson.oauthAccount).toEqual({ accountUuid: 'source-account' });
    expect(runtimeClaudeJson.session).toBe('keep-session');
    writeFileSync(sourceClaudeJsonPath, JSON.stringify({ oauthAccount: null }));
    runtimeClaudeJson = JSON.parse(readFileSync(join(prepareOmcLaunchConfigDir(configDir), '.claude.json'), 'utf-8')) as Record<string, unknown>;
    expect(runtimeClaudeJson.oauthAccount).toBeUndefined();
    expect(runtimeClaudeJson.session).toBe('keep-session');
  });

  it('promotes a fresher nested runtime credential and preserves unrelated base keys', () => {
    const configDir = join(tempRoot!, '.claude');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');
    writeFileSync(join(configDir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'same-account' } }));
    const credentialsPath = join(configDir, '.credentials.json');
    writeFileSync(credentialsPath, JSON.stringify({
      claudeAiOauth: { accessToken: 'base-token', expiresAt: 100, refreshToken: 'base-refresh' },
      unrelated: 'preserve-me',
    }));

    const runtimeDir = prepareOmcLaunchConfigDir(configDir);
    writeFileSync(join(runtimeDir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'same-account' } }));
    rmSync(join(runtimeDir, '.credentials.json'), { force: true });
    writeFileSync(join(runtimeDir, '.credentials.json'), JSON.stringify({
      claudeAiOauth: { accessToken: 'runtime-token', expiresAt: 200, refreshToken: 'runtime-refresh' },
    }));

    const rebuiltRuntimeDir = prepareOmcLaunchConfigDir(configDir);
    const baseCredentials = JSON.parse(readFileSync(credentialsPath, 'utf-8')) as Record<string, unknown>;
    const runtimeCredentialsPath = join(rebuiltRuntimeDir, '.credentials.json');

    expect((baseCredentials.claudeAiOauth as Record<string, unknown>).accessToken).toBe('runtime-token');
    expect(baseCredentials.unrelated).toBe('preserve-me');
    expect(lstatSync(runtimeCredentialsPath).isSymbolicLink()).toBe(true);
    expect(readlinkSync(runtimeCredentialsPath)).toBe(credentialsPath);
  });

  it('promotes a fresher credential when UUID matches despite stale email metadata', () => {
    const configDir = join(tempRoot!, '.claude');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');
    writeFileSync(join(configDir, '.claude.json'), JSON.stringify({
      oauthAccount: { accountUuid: 'same-account', emailAddress: 'Current@Example.com' },
    }));
    const credentialsPath = join(configDir, '.credentials.json');
    writeFileSync(credentialsPath, JSON.stringify({
      claudeAiOauth: { accessToken: 'base-token', expiresAt: 100 },
    }));

    const runtimeDir = prepareOmcLaunchConfigDir(configDir);
    writeFileSync(join(runtimeDir, '.claude.json'), JSON.stringify({
      oauthAccount: { accountUuid: 'same-account', emailAddress: 'stale@example.COM' },
    }));
    rmSync(join(runtimeDir, '.credentials.json'), { force: true });
    writeFileSync(join(runtimeDir, '.credentials.json'), JSON.stringify({
      claudeAiOauth: { accessToken: 'runtime-token', expiresAt: 200 },
    }));

    prepareOmcLaunchConfigDir(configDir);
    const baseCredentials = JSON.parse(readFileSync(credentialsPath, 'utf-8')) as Record<string, unknown>;
    expect((baseCredentials.claudeAiOauth as Record<string, unknown>).accessToken).toBe('runtime-token');
  });

  it('promotes a fresher credential when a shared email identity matches case-insensitively', () => {
    const configDir = join(tempRoot!, '.claude');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');
    writeFileSync(join(configDir, '.claude.json'), JSON.stringify({
      oauthAccount: { emailAddress: 'User@Example.com' },
    }));
    const credentialsPath = join(configDir, '.credentials.json');
    writeFileSync(credentialsPath, JSON.stringify({
      claudeAiOauth: { accessToken: 'base-token', expiresAt: 100 },
    }));

    const runtimeDir = prepareOmcLaunchConfigDir(configDir);
    writeFileSync(join(runtimeDir, '.claude.json'), JSON.stringify({
      oauthAccount: { emailAddress: 'user@example.COM' },
    }));
    rmSync(join(runtimeDir, '.credentials.json'), { force: true });
    writeFileSync(join(runtimeDir, '.credentials.json'), JSON.stringify({
      claudeAiOauth: { accessToken: 'runtime-token', expiresAt: 200 },
    }));

    prepareOmcLaunchConfigDir(configDir);
    const baseCredentials = JSON.parse(readFileSync(credentialsPath, 'utf-8')) as Record<string, unknown>;
    expect((baseCredentials.claudeAiOauth as Record<string, unknown>).accessToken).toBe('runtime-token');
  });

  it('blocks credential promotion when account emails appear only in different fields', () => {
    const configDir = join(tempRoot!, '.claude');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');
    writeFileSync(join(configDir, '.claude.json'), JSON.stringify({
      oauthAccount: { emailAddress: 'same@example.com' },
    }));
    const credentialsPath = join(configDir, '.credentials.json');
    writeFileSync(credentialsPath, JSON.stringify({
      claudeAiOauth: { accessToken: 'base-token', expiresAt: 100 },
    }));

    const runtimeDir = prepareOmcLaunchConfigDir(configDir);
    writeFileSync(join(runtimeDir, '.claude.json'), JSON.stringify({
      oauthAccount: { email: 'same@example.com' },
    }));
    rmSync(join(runtimeDir, '.credentials.json'), { force: true });
    writeFileSync(join(runtimeDir, '.credentials.json'), JSON.stringify({
      claudeAiOauth: { accessToken: 'runtime-token', expiresAt: 200 },
    }));

    prepareOmcLaunchConfigDir(configDir);
    const baseCredentials = JSON.parse(readFileSync(credentialsPath, 'utf-8')) as Record<string, unknown>;
    expect((baseCredentials.claudeAiOauth as Record<string, unknown>).accessToken).toBe('base-token');
  });

  it('does not promote a high-expiry runtime credential without an access token', () => {
    const configDir = join(tempRoot!, '.claude');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');
    const credentialsPath = join(configDir, '.credentials.json');
    writeFileSync(credentialsPath, JSON.stringify({ claudeAiOauth: { accessToken: 'base-token', expiresAt: 100 } }));

    const runtimeDir = prepareOmcLaunchConfigDir(configDir);
    rmSync(join(runtimeDir, '.credentials.json'), { force: true });
    writeFileSync(join(runtimeDir, '.credentials.json'), JSON.stringify({
      claudeAiOauth: { refreshToken: 'runtime-refresh', expiresAt: 999 },
    }));

    prepareOmcLaunchConfigDir(configDir);
    const baseCredentials = JSON.parse(readFileSync(credentialsPath, 'utf-8')) as Record<string, unknown>;
    expect((baseCredentials.claudeAiOauth as Record<string, unknown>).accessToken).toBe('base-token');
    expect((baseCredentials.claudeAiOauth as Record<string, unknown>).expiresAt).toBe(100);
  });

  it('does not resurrect a runtime credential when the base credential file is missing', () => {
    const configDir = join(tempRoot!, '.claude');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');

    const runtimeDir = prepareOmcLaunchConfigDir(configDir);
    const runtimeCredentialsPath = join(runtimeDir, '.credentials.json');
    writeFileSync(runtimeCredentialsPath, JSON.stringify({
      accessToken: 'runtime-token',
      expiresAt: 999,
    }));

    const rebuiltRuntimeDir = prepareOmcLaunchConfigDir(configDir);
    expect(existsSync(join(configDir, '.credentials.json'))).toBe(false);
    expect(existsSync(join(rebuiltRuntimeDir, '.credentials.json'))).toBe(false);
  });

  it('blocks credential promotion when source and runtime account identities differ', () => {
    const configDir = join(tempRoot!, '.claude');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');
    writeFileSync(join(configDir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'source-account' } }));
    const credentialsPath = join(configDir, '.credentials.json');
    writeFileSync(credentialsPath, JSON.stringify({ claudeAiOauth: { accessToken: 'base-token', expiresAt: 100 } }));

    const runtimeDir = prepareOmcLaunchConfigDir(configDir);
    writeFileSync(join(runtimeDir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'different-account' } }));
    rmSync(join(runtimeDir, '.credentials.json'), { force: true });
    writeFileSync(join(runtimeDir, '.credentials.json'), JSON.stringify({
      claudeAiOauth: { accessToken: 'runtime-token', expiresAt: 999 },
    }));

    prepareOmcLaunchConfigDir(configDir);
    const baseCredentials = JSON.parse(readFileSync(credentialsPath, 'utf-8')) as Record<string, unknown>;
    expect((baseCredentials.claudeAiOauth as Record<string, unknown>).accessToken).toBe('base-token');
    expect((baseCredentials.claudeAiOauth as Record<string, unknown>).expiresAt).toBe(100);
  });

  it('blocks credential promotion when credential account identities conflict despite matching metadata', () => {
    const configDir = join(tempRoot!, '.claude');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');
    writeFileSync(join(configDir, '.claude.json'), JSON.stringify({
      oauthAccount: { accountUuid: 'same-account' },
    }));
    const credentialsPath = join(configDir, '.credentials.json');
    writeFileSync(credentialsPath, JSON.stringify({
      claudeAiOauth: { accessToken: 'base-token', expiresAt: 100, accountUuid: 'base-account' },
    }));

    const runtimeDir = prepareOmcLaunchConfigDir(configDir);
    writeFileSync(join(runtimeDir, '.claude.json'), JSON.stringify({
      oauthAccount: { accountUuid: 'same-account' },
    }));
    rmSync(join(runtimeDir, '.credentials.json'), { force: true });
    writeFileSync(join(runtimeDir, '.credentials.json'), JSON.stringify({
      claudeAiOauth: { accessToken: 'runtime-token', expiresAt: 999, accountUuid: 'runtime-account' },
    }));

    prepareOmcLaunchConfigDir(configDir);
    const baseCredentials = JSON.parse(readFileSync(credentialsPath, 'utf-8')) as Record<string, unknown>;
    expect((baseCredentials.claudeAiOauth as Record<string, unknown>).accessToken).toBe('base-token');
    expect((baseCredentials.claudeAiOauth as Record<string, unknown>).expiresAt).toBe(100);
  });

  it('blocks credential promotion when credential email identities conflict despite matching metadata', () => {
    const configDir = join(tempRoot!, '.claude');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');
    writeFileSync(join(configDir, '.claude.json'), JSON.stringify({
      oauthAccount: { accountUuid: 'same-account' },
    }));
    const credentialsPath = join(configDir, '.credentials.json');
    writeFileSync(credentialsPath, JSON.stringify({
      claudeAiOauth: {
        accessToken: 'base-token',
        expiresAt: 100,
        emailAddress: 'base@example.com',
      },
    }));

    const runtimeDir = prepareOmcLaunchConfigDir(configDir);
    writeFileSync(join(runtimeDir, '.claude.json'), JSON.stringify({
      oauthAccount: { accountUuid: 'same-account' },
    }));
    rmSync(join(runtimeDir, '.credentials.json'), { force: true });
    writeFileSync(join(runtimeDir, '.credentials.json'), JSON.stringify({
      claudeAiOauth: {
        accessToken: 'runtime-token',
        expiresAt: 999,
        emailAddress: 'runtime@example.com',
      },
    }));

    prepareOmcLaunchConfigDir(configDir);
    const baseCredentials = JSON.parse(readFileSync(credentialsPath, 'utf-8')) as Record<string, unknown>;
    expect((baseCredentials.claudeAiOauth as Record<string, unknown>).accessToken).toBe('base-token');
    expect((baseCredentials.claudeAiOauth as Record<string, unknown>).expiresAt).toBe(100);
  });

  it('blocks credential promotion when only the base credential has a stable identity', () => {
    const configDir = join(tempRoot!, '.claude');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');
    writeFileSync(join(configDir, '.claude.json'), JSON.stringify({
      oauthAccount: { accountUuid: 'stale-account' },
    }));
    const credentialsPath = join(configDir, '.credentials.json');
    writeFileSync(credentialsPath, JSON.stringify({
      claudeAiOauth: {
        accessToken: 'base-token',
        refreshToken: 'base-refresh',
        expiresAt: 100,
        accountUuid: 'current-account',
      },
    }));

    const runtimeDir = prepareOmcLaunchConfigDir(configDir);
    writeFileSync(join(runtimeDir, '.claude.json'), JSON.stringify({
      oauthAccount: { accountUuid: 'stale-account' },
    }));
    rmSync(join(runtimeDir, '.credentials.json'), { force: true });
    writeFileSync(join(runtimeDir, '.credentials.json'), JSON.stringify({
      claudeAiOauth: { accessToken: 'runtime-token', expiresAt: 999 },
    }));

    prepareOmcLaunchConfigDir(configDir);
    const baseCredentials = JSON.parse(readFileSync(credentialsPath, 'utf-8')) as Record<string, unknown>;
    expect((baseCredentials.claudeAiOauth as Record<string, unknown>).accessToken).toBe('base-token');
    expect((baseCredentials.claudeAiOauth as Record<string, unknown>).refreshToken).toBe('base-refresh');
  });

  it('promotes a fresher credential when credential UUID matches despite stale email', () => {
    const configDir = join(tempRoot!, '.claude');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');
    writeFileSync(join(configDir, '.claude.json'), JSON.stringify({
      oauthAccount: { accountUuid: 'same-account' },
    }));
    const credentialsPath = join(configDir, '.credentials.json');
    writeFileSync(credentialsPath, JSON.stringify({
      claudeAiOauth: {
        accessToken: 'base-token',
        expiresAt: 100,
        accountUuid: 'same-account',
        emailAddress: 'current@example.com',
      },
    }));

    const runtimeDir = prepareOmcLaunchConfigDir(configDir);
    writeFileSync(join(runtimeDir, '.claude.json'), JSON.stringify({
      oauthAccount: { accountUuid: 'same-account' },
    }));
    rmSync(join(runtimeDir, '.credentials.json'), { force: true });
    writeFileSync(join(runtimeDir, '.credentials.json'), JSON.stringify({
      claudeAiOauth: {
        accessToken: 'runtime-token',
        expiresAt: 999,
        accountUuid: 'same-account',
        emailAddress: 'stale@example.com',
      },
    }));

    prepareOmcLaunchConfigDir(configDir);
    const baseCredentials = JSON.parse(readFileSync(credentialsPath, 'utf-8')) as Record<string, unknown>;
    expect((baseCredentials.claudeAiOauth as Record<string, unknown>).accessToken).toBe('runtime-token');
  });

  it('blocks credential promotion when either account identity is missing', () => {
    const configDir = join(tempRoot!, '.claude');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');
    writeFileSync(join(configDir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'source-account' } }));
    const credentialsPath = join(configDir, '.credentials.json');
    writeFileSync(credentialsPath, JSON.stringify({ claudeAiOauth: { accessToken: 'base-token', expiresAt: 100 } }));

    const runtimeDir = prepareOmcLaunchConfigDir(configDir);
    // Runtime has no oauthAccount after a forced rewrite
    writeFileSync(join(runtimeDir, '.claude.json'), JSON.stringify({ session: 'no-account-meta' }));
    rmSync(join(runtimeDir, '.credentials.json'), { force: true });
    writeFileSync(join(runtimeDir, '.credentials.json'), JSON.stringify({
      claudeAiOauth: { accessToken: 'runtime-token', expiresAt: 999 },
    }));

    prepareOmcLaunchConfigDir(configDir);
    const baseCredentials = JSON.parse(readFileSync(credentialsPath, 'utf-8')) as Record<string, unknown>;
    expect((baseCredentials.claudeAiOauth as Record<string, unknown>).accessToken).toBe('base-token');
    expect((baseCredentials.claudeAiOauth as Record<string, unknown>).expiresAt).toBe(100);
  });

  it('inherits lastOnboardingVersion using semver-aware comparison', () => {
    const configDir = join(tempRoot!, '.claude');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');
    writeFileSync(join(configDir, '.claude.json'), JSON.stringify({ lastOnboardingVersion: '2.10.0' }));

    const runtimeDir = prepareOmcLaunchConfigDir(configDir);
    writeFileSync(join(runtimeDir, '.claude.json'), JSON.stringify({ lastOnboardingVersion: '2.9.0' }));
    const rebuilt = prepareOmcLaunchConfigDir(configDir);
    const runtimeClaudeJson = JSON.parse(readFileSync(join(rebuilt, '.claude.json'), 'utf-8')) as Record<string, unknown>;
    expect(runtimeClaudeJson.lastOnboardingVersion).toBe('2.10.0');
  });


  it('updates a symlink target during credential promotion without replacing the symlink', () => {
    const configDir = join(tempRoot!, '.claude');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');
    writeFileSync(join(configDir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'same-account' } }));
    const targetCredentialsPath = join(tempRoot!, 'credentials-target.json');
    const credentialsPath = join(configDir, '.credentials.json');
    writeFileSync(targetCredentialsPath, JSON.stringify({
      claudeAiOauth: { accessToken: 'base-token', expiresAt: 100 },
      unrelated: 'preserve-me',
    }));
    symlinkSync(targetCredentialsPath, credentialsPath);

    const runtimeDir = prepareOmcLaunchConfigDir(configDir);
    writeFileSync(join(runtimeDir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'same-account' } }));
    rmSync(join(runtimeDir, '.credentials.json'), { force: true });
    writeFileSync(join(runtimeDir, '.credentials.json'), JSON.stringify({
      claudeAiOauth: { accessToken: 'runtime-token', expiresAt: 200 },
    }));

    prepareOmcLaunchConfigDir(configDir);
    expect(lstatSync(credentialsPath).isSymbolicLink()).toBe(true);
    expect(readlinkSync(credentialsPath)).toBe(targetCredentialsPath);
    const targetCredentials = JSON.parse(readFileSync(targetCredentialsPath, 'utf-8')) as Record<string, unknown>;
    expect((targetCredentials.claudeAiOauth as Record<string, unknown>).accessToken).toBe('runtime-token');
    expect(targetCredentials.unrelated).toBe('preserve-me');
  });

  it.skipIf(process.platform === 'win32')('resolves a credential symlink chain beyond the former depth cap without replacing links', () => {
    const configDir = join(tempRoot!, '.claude');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');
    writeFileSync(join(configDir, '.claude.json'), JSON.stringify({
      oauthAccount: { accountUuid: 'same-account' },
    }));
    const finalCredentialsPath = join(tempRoot!, 'credentials-final.json');
    const chainPaths = Array.from(
      { length: 20 },
      (_, index) => join(tempRoot!, `credentials-link-${index}.json`),
    );
    const credentialsPath = join(configDir, '.credentials.json');
    writeFileSync(finalCredentialsPath, JSON.stringify({
      claudeAiOauth: { accessToken: 'base-token', expiresAt: 100 },
    }));
    for (let index = chainPaths.length - 1; index >= 0; index -= 1) {
      symlinkSync(chainPaths[index + 1] ?? finalCredentialsPath, chainPaths[index]);
    }
    symlinkSync(chainPaths[0], credentialsPath);

    const runtimeDir = prepareOmcLaunchConfigDir(configDir);
    writeFileSync(join(runtimeDir, '.claude.json'), JSON.stringify({
      oauthAccount: { accountUuid: 'same-account' },
    }));
    rmSync(join(runtimeDir, '.credentials.json'), { force: true });
    writeFileSync(join(runtimeDir, '.credentials.json'), JSON.stringify({
      claudeAiOauth: { accessToken: 'runtime-token', expiresAt: 200 },
    }));

    prepareOmcLaunchConfigDir(configDir);
    expect(lstatSync(credentialsPath).isSymbolicLink()).toBe(true);
    expect(readlinkSync(credentialsPath)).toBe(chainPaths[0]);
    for (let index = 0; index < chainPaths.length; index += 1) {
      expect(lstatSync(chainPaths[index]).isSymbolicLink()).toBe(true);
      expect(readlinkSync(chainPaths[index])).toBe(chainPaths[index + 1] ?? finalCredentialsPath);
    }
    expect(lstatSync(finalCredentialsPath).isSymbolicLink()).toBe(false);
    const finalCredentials = JSON.parse(readFileSync(finalCredentialsPath, 'utf-8')) as Record<string, unknown>;
    expect((finalCredentials.claudeAiOauth as Record<string, unknown>).accessToken).toBe('runtime-token');
  });

  it.skipIf(process.platform === 'win32')('fails closed for a credential symlink cycle without mutating the final target', () => {
    const configDir = join(tempRoot!, '.claude');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');
    writeFileSync(join(configDir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'same-account' } }));
    const first = join(tempRoot!, 'cycle-a.json');
    const second = join(tempRoot!, 'cycle-b.json');
    const credentialsPath = join(configDir, '.credentials.json');
    symlinkSync(second, first);
    symlinkSync(first, second);
    symlinkSync(first, credentialsPath);
    const runtimeDir = prepareOmcLaunchConfigDir(configDir);
    writeFileSync(join(runtimeDir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'same-account' } }));
    rmSync(join(runtimeDir, '.credentials.json'), { force: true });
    writeFileSync(join(runtimeDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'runtime-token', expiresAt: 200 } }));
    expect(() => prepareOmcLaunchConfigDir(configDir)).toThrow(/Unable to read or parse base Claude credentials/);
    expect(readlinkSync(credentialsPath)).toBe(first);
    expect(readlinkSync(second)).toBe(first);
  });

  it('keeps runtime session data when source .claude.json is absent, invalid, or has no mcpServers', () => {
    const homeDir = join(tempRoot!, 'home');
    const configDir = join(homeDir, '.claude');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');

    const runtimeDir = prepareOmcLaunchConfigDir(configDir);
    const runtimeClaudeJsonPath = join(runtimeDir, '.claude.json');
    writeFileSync(runtimeClaudeJsonPath, '{"session":"keep-absent"}');

    prepareOmcLaunchConfigDir(configDir);
    expect(readFileSync(runtimeClaudeJsonPath, 'utf-8')).toBe('{"session":"keep-absent"}');

    writeFileSync(join(homeDir, '.claude.json'), '{not json');
    writeFileSync(runtimeClaudeJsonPath, '{"session":"keep-invalid"}');
    prepareOmcLaunchConfigDir(configDir);
    expect(readFileSync(runtimeClaudeJsonPath, 'utf-8')).toBe('{"session":"keep-invalid"}');

    writeFileSync(join(homeDir, '.claude.json'), JSON.stringify({ projects: {} }, null, 2));
    writeFileSync(runtimeClaudeJsonPath, '{"session":"keep-no-mcp"}');
    prepareOmcLaunchConfigDir(configDir);
    expect(readFileSync(runtimeClaudeJsonPath, 'utf-8')).toBe('{"session":"keep-no-mcp"}');
  });

  it('removes non-mirrored runtime junk across runtime config dir rebuilds', () => {
    const configDir = join(tempRoot!, '.claude');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');

    const runtimeDir = prepareOmcLaunchConfigDir(configDir);
    writeFileSync(join(runtimeDir, 'junk.txt'), 'remove me');
    mkdirSync(join(runtimeDir, 'junk-dir'), { recursive: true });
    writeFileSync(join(runtimeDir, 'junk-dir', 'nested.txt'), 'remove me too');

    const rebuiltRuntimeDir = prepareOmcLaunchConfigDir(configDir);

    expect(rebuiltRuntimeDir).toBe(runtimeDir);
    expect(existsSync(join(rebuiltRuntimeDir, 'junk.txt'))).toBe(false);
    expect(existsSync(join(rebuiltRuntimeDir, 'junk-dir'))).toBe(false);
  });

  it('leaves CLAUDE_CONFIG_DIR unchanged when no preserved companion exists', () => {
    const configDir = join(tempRoot!, '.claude');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE.md'), '<!-- OMC:START -->\n# OMC base\n<!-- OMC:END -->\n');

    expect(prepareOmcLaunchConfigDir(configDir)).toBe(configDir);
    expect(existsSync(join(configDir, '.omc-launch'))).toBe(false);
  });

  it('does not keep CLAUDE_CONFIG_DIR set when it resolves to the default ~/.claude path', async () => {
    const configDir = join(tempRoot!, 'home', '.claude');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE.md'), '# User config\n');
    process.env.CLAUDE_CONFIG_DIR = configDir;

    await launchCommand(['--print']);

    expect(process.env.CLAUDE_CONFIG_DIR).toBeUndefined();
  });

  it('preserves explicit non-default CLAUDE_CONFIG_DIR values when no companion exists', async () => {
    const configDir = join(tempRoot!, 'custom-claude');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE.md'), '# Custom user config\n');
    process.env.CLAUDE_CONFIG_DIR = configDir;

    await launchCommand(['--print']);

    expect(process.env.CLAUDE_CONFIG_DIR).toBe(configDir);
  });
});

// ---------------------------------------------------------------------------
// isPrintMode
// ---------------------------------------------------------------------------
describe('isPrintMode', () => {
  it('detects --print flag', () => {
    expect(isPrintMode(['--print', 'say hello'])).toBe(true);
  });

  it('detects -p flag', () => {
    expect(isPrintMode(['-p', 'say hello'])).toBe(true);
  });

  it('returns false when no print flag', () => {
    expect(isPrintMode(['--madmax', '--verbose'])).toBe(false);
  });

  it('returns false for empty args', () => {
    expect(isPrintMode([])).toBe(false);
  });

  it('detects --print among other flags', () => {
    expect(isPrintMode(['--madmax', '--print', 'say hello'])).toBe(true);
  });

  it('does not match partial flags like --print-something', () => {
    expect(isPrintMode(['--print-something'])).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// runClaude — print mode bypasses tmux (issue #1665)
// ---------------------------------------------------------------------------
describe('runClaude — print mode bypasses tmux (issue #1665)', () => {
  let processExitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetAllMocks();
    processExitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    (execFileSync as ReturnType<typeof vi.fn>).mockReturnValue(Buffer.from(''));
  });

  afterEach(() => {
    processExitSpy.mockRestore();
  });

  it('runs claude directly when --print is present (outside-tmux policy)', () => {
    (resolveLaunchPolicy as ReturnType<typeof vi.fn>).mockReturnValue('outside-tmux');

    runClaude('/tmp', ['--print', 'say hello'], 'sid');

    const calls = vi.mocked(execFileSync).mock.calls;
    // Should call claude directly, NOT tmux
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe('claude');
    expect(calls[0][1]).toEqual(['--print', 'say hello']);
    expect(calls[0][2]).toEqual(expect.objectContaining({ stdio: 'inherit' }));
  });

  it('runs claude directly when -p is present (outside-tmux policy)', () => {
    (resolveLaunchPolicy as ReturnType<typeof vi.fn>).mockReturnValue('outside-tmux');

    runClaude('/tmp', ['-p', 'say hello'], 'sid');

    const calls = vi.mocked(execFileSync).mock.calls;
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe('claude');
  });

  it('runs claude directly when --print is present (inside-tmux policy)', () => {
    (resolveLaunchPolicy as ReturnType<typeof vi.fn>).mockReturnValue('inside-tmux');

    runClaude('/tmp', ['--dangerously-skip-permissions', '--print', 'say hello'], 'sid');

    const calls = vi.mocked(execFileSync).mock.calls;
    // Should NOT call tmux set-option (mouse config), just claude directly
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe('claude');
  });

  it('does not bypass tmux when --print is absent', () => {
    (resolveLaunchPolicy as ReturnType<typeof vi.fn>).mockReturnValue('outside-tmux');

    runClaude('/tmp', ['--dangerously-skip-permissions'], 'sid');

    // tmux calls go through tmuxExec, not execFileSync
    expect(vi.mocked(tmuxExec).mock.calls.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// buildEnvExportPrefix — unit tests
// ---------------------------------------------------------------------------
describe('buildEnvExportPrefix', () => {
  const savedEnv: Record<string, string | undefined> = {};
  const testVars = ['TEST_VAR_A', 'TEST_VAR_B', 'TEST_VAR_C'];

  beforeEach(() => {
    for (const key of testVars) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of testVars) {
      if (savedEnv[key] !== undefined) {
        process.env[key] = savedEnv[key];
      } else {
        delete process.env[key];
      }
    }
  });

  it('unsets vars that are not set in the launching shell', () => {
    expect(buildEnvExportPrefix(testVars)).toBe('unset TEST_VAR_A; unset TEST_VAR_B; unset TEST_VAR_C; ');
  });

  it('builds export statement for a single set var', () => {
    process.env.TEST_VAR_A = '/some/path';
    const result = buildEnvExportPrefix(['TEST_VAR_A']);
    expect(result).toBe("export TEST_VAR_A='/some/path'; ");
  });

  it('builds semicolon-separated exports for multiple set vars', () => {
    process.env.TEST_VAR_A = 'aaa';
    process.env.TEST_VAR_B = 'bbb';
    const result = buildEnvExportPrefix(['TEST_VAR_A', 'TEST_VAR_B', 'TEST_VAR_C']);
    expect(result).toBe("export TEST_VAR_A='aaa'; export TEST_VAR_B='bbb'; unset TEST_VAR_C; ");
  });

  it('skips unset vars and only exports defined ones', () => {
    process.env.TEST_VAR_B = 'only-b';
    const result = buildEnvExportPrefix(testVars);
    expect(result).toBe("unset TEST_VAR_A; export TEST_VAR_B='only-b'; unset TEST_VAR_C; ");
  });

  it('exports vars with empty string values', () => {
    process.env.TEST_VAR_A = '';
    const result = buildEnvExportPrefix(['TEST_VAR_A']);
    expect(result).toBe("export TEST_VAR_A=''; ");
  });
});

// ---------------------------------------------------------------------------
// buildEnvExportPrefix — shell quoting
// ---------------------------------------------------------------------------
describe('buildEnvExportPrefix — quoting', () => {
  const saved = process.env.TEST_QUOTE_VAR;

  afterEach(() => {
    if (saved !== undefined) {
      process.env.TEST_QUOTE_VAR = saved;
    } else {
      delete process.env.TEST_QUOTE_VAR;
    }
  });

  it('preserves nested apostrophes and shell metacharacters literally', () => {
    process.env.TEST_QUOTE_VAR = `a'b "$HOME"; $(touch /tmp/should-not-run)`;
    expect(buildEnvExportPrefix(['TEST_QUOTE_VAR'])).toBe(
      `export TEST_QUOTE_VAR='a'"'"'b "$HOME"; $(touch /tmp/should-not-run)'; `,
    );
    expect(quoteShellArg(`a'b "$HOME"; $(touch /tmp/should-not-run)`)).toContain(`'"'"'`);
  });
});

// ---------------------------------------------------------------------------
// TMUX_ENV_FORWARD — allowlist contract
// ---------------------------------------------------------------------------
describe('TMUX_ENV_FORWARD allowlist', () => {
  it('includes CLAUDE_CONFIG_DIR', () => {
    expect(TMUX_ENV_FORWARD).toContain('CLAUDE_CONFIG_DIR');
  });

  it('includes all OMC launch flags', () => {
    for (const name of ['OMC_NOTIFY', 'OMC_OPENCLAW', 'OMC_TELEGRAM', 'OMC_DISCORD', 'OMC_SLACK', 'OMC_WEBHOOK']) {
      expect(TMUX_ENV_FORWARD).toContain(name);
    }
  });
});

// ---------------------------------------------------------------------------
// runClaude outside-tmux — env forwarding into tmux command
// ---------------------------------------------------------------------------
describe('runClaude outside-tmux — env forwarding', () => {
  const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;

  beforeEach(() => {
    vi.resetAllMocks();
    (execFileSync as ReturnType<typeof vi.fn>).mockReturnValue(Buffer.from(''));
    (resolveLaunchPolicy as ReturnType<typeof vi.fn>).mockReturnValue('outside-tmux');
  });

  afterEach(() => {
    if (savedConfigDir !== undefined) {
      process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
    } else {
      delete process.env.CLAUDE_CONFIG_DIR;
    }
  });

  it('injects CLAUDE_CONFIG_DIR export into the tmux shell command', () => {
    process.env.CLAUDE_CONFIG_DIR = '/custom/config';
    vi.mocked(isNativeWindowsShell).mockReturnValue(false);

    runClaude('/tmp', [], 'sid');

    const wrapCall = vi.mocked(wrapWithLoginShell).mock.calls[0];
    expect(wrapCall).toBeDefined();
    expect(wrapCall[0]).toContain("export CLAUDE_CONFIG_DIR='/custom/config';");
  });

  it('places env exports before the sleep/claude command', () => {
    process.env.CLAUDE_CONFIG_DIR = '/custom/config';
    vi.mocked(isNativeWindowsShell).mockReturnValue(false);

    runClaude('/tmp', [], 'sid');

    const cmdString = vi.mocked(wrapWithLoginShell).mock.calls[0][0];
    const exportIdx = cmdString.indexOf('export CLAUDE_CONFIG_DIR');
    const sleepIdx = cmdString.indexOf('sleep 0.3');
    expect(exportIdx).toBeGreaterThanOrEqual(0);
    expect(sleepIdx).toBeGreaterThan(exportIdx);
  });

  it('forwards POSIX credentials through a path-only new-session transport', () => {
    const savedApiKey = process.env.ANTHROPIC_API_KEY;
    const secret = "new-session secret; it's not inline";
    process.env.ANTHROPIC_API_KEY = secret;
    vi.mocked(isNativeWindowsShell).mockReturnValue(false);

    try {
      runClaude('/tmp', [], 'sid');

      const newSessionArgs = vi.mocked(tmuxExec).mock.calls.find(([args]) => args[0] === 'new-session')?.[0];
      const command = String(newSessionArgs?.at(-1));
      expect(command).not.toContain(secret);
      expect(command).toContain('omc-launch-env-');
      expect(command).toContain('/env.sh');

      const envFile = command.match(/(\/[^'\s]*omc-launch-env-[^'\s]*\/env\.sh)/)?.[1];
      expect(envFile).toBeDefined();
      expect(lstatSync(envFile as string).mode & 0o777).toBe(0o600);
      expect(readFileSync(envFile as string, 'utf8')).toContain("export ANTHROPIC_API_KEY='");
      expect(readFileSync(envFile as string, 'utf8')).toContain('new-session secret');
      rmSync(dirname(envFile as string), { recursive: true, force: true });
    } finally {
      if (savedApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = savedApiKey;
    }
  });

  it('returns an idempotent secure transport cleanup handle', () => {
    const savedApiKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'cleanup-secret';
    vi.mocked(isNativeWindowsShell).mockReturnValue(false);

    try {
      const transport = buildSensitiveEnvFilePrefix(['ANTHROPIC_API_KEY']);
      expect(transport.paths).toHaveLength(2);
      expect(transport.prefix).toContain('omc-launch-env-');
      expect(existsSync(transport.paths[0])).toBe(true);
      expect(existsSync(transport.paths[1])).toBe(true);
      transport.cleanup();
      transport.cleanup();
      expect(existsSync(transport.paths[0])).toBe(false);
      expect(existsSync(transport.paths[1])).toBe(false);
    } finally {
      if (savedApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = savedApiKey;
    }
  });

  it('does not inject exports when no forwarded vars are set', () => {
    const saved = { ...process.env };
    for (const name of Object.keys(process.env)) delete process.env[name];
    vi.mocked(isNativeWindowsShell).mockReturnValue(false);

    try {
      runClaude('/tmp', [], 'sid');

      const cmdString = vi.mocked(wrapWithLoginShell).mock.calls[0][0];
      expect(cmdString).not.toContain('export ');
    } finally {
      for (const name of Object.keys(process.env)) delete process.env[name];
      Object.assign(process.env, saved);
    }
  });

  it('does not forward TERM because tmux owns the pane terminal type', () => {
    const savedTerm = process.env.TERM;
    process.env.TERM = 'outer-term-should-not-leak';
    vi.mocked(isNativeWindowsShell).mockReturnValue(false);

    try {
      runClaude('/tmp', [], 'sid');

      const command = vi.mocked(wrapWithLoginShell).mock.calls[0][0];
      expect(command).not.toContain('TERM=');
      expect(command).not.toContain('export TERM');
    } finally {
      if (savedTerm === undefined) delete process.env.TERM;
      else process.env.TERM = savedTerm;
    }
  });

  it('canonicalizes a Windows Path entry to PATH when forwarding the live environment', () => {
    const originalPlatform = process.platform;
    const savedPath = process.env.PATH;
    const savedPathCasing = process.env.Path;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    delete process.env.PATH;
    process.env.Path = 'C:\\live\\claude-bin';
    vi.mocked(isNativeWindowsShell).mockReturnValue(false);

    try {
      runClaude('/tmp', [], 'sid');

      const command = vi.mocked(wrapWithLoginShell).mock.calls[0][0];
      expect(command).toContain("export PATH='C:\\live\\claude-bin';");
      expect(command).not.toContain('export Path=');
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
      if (savedPath === undefined) delete process.env.PATH;
      else process.env.PATH = savedPath;
      if (savedPathCasing === undefined) delete process.env.Path;
      else process.env.Path = savedPathCasing;
    }
  });

  it('passes a cmd-friendly raw command string into login-shell wrapping on native Windows', () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    process.env.CLAUDE_CONFIG_DIR = 'C:\\Users\\bellman\\config dir';
    vi.mocked(isNativeWindowsShell).mockReturnValue(true);

    runClaude('/tmp', ['--print-system-prompt', 'hello world'], 'sid');

    expect(vi.mocked(buildTmuxShellCommandWithEnv)).toHaveBeenCalledWith(
      'claude',
      ['--print-system-prompt', 'hello world'],
      expect.objectContaining({ CLAUDE_CONFIG_DIR: 'C:\\Users\\bellman\\config dir' }),
    );
    const rawCommand = vi.mocked(wrapWithLoginShell).mock.calls[0][0];
    expect(rawCommand).toContain('CLAUDE_CONFIG_DIR=C:\\Users\\bellman\\config dir');
    expect(rawCommand).toContain('claude --print-system-prompt "hello world"');
    expect(rawCommand).not.toContain('sleep 0.3');
    expect(rawCommand).not.toContain('tcflush');

    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  });

  it('keeps credential values off the native psmux command line while preserving percent escaping', () => {
    const originalPlatform = process.platform;
    const savedApiKey = process.env.ANTHROPIC_API_KEY;
    const secret = 'literal%PATH%';
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    process.env.ANTHROPIC_API_KEY = secret;
    vi.mocked(isNativeWindowsShell).mockReturnValue(true);

    try {
      runClaude('/tmp', [], 'sid');

      const rawCommand = String(vi.mocked(tmuxExec).mock.calls.find(([args]) => args[0] === 'new-session')?.[0].at(-1));
      expect(rawCommand).not.toContain(secret);
      expect(rawCommand).not.toContain('literal%%%%PATH%%%%');
      expect(rawCommand).toContain('call ');
      expect(rawCommand).toContain('env.cmd');

      const envFileMatch = rawCommand.match(/call (?:"([^"]+)"|(\S+env\.cmd))/);
      const envFile = envFileMatch?.[1] ?? envFileMatch?.[2];
      expect(envFile).toBeDefined();
      expect(readFileSync(envFile as string, 'utf8')).toContain(`set "ANTHROPIC_API_KEY=literal%%PATH%%"`);
      rmSync(dirname(envFile as string), { recursive: true, force: true });
      const envArgs = vi.mocked(buildTmuxShellCommandWithEnv).mock.calls.at(-1)?.[2] as Record<string, string>;
      expect(envArgs).not.toHaveProperty('ANTHROPIC_API_KEY');
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
      if (savedApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = savedApiKey;
    }
  });

  it('rejects newline values before composing a native psmux command', async () => {
    const originalPlatform = process.platform;
    const savedApiKey = process.env.ANTHROPIC_API_KEY;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    process.env.ANTHROPIC_API_KEY = 'line\nbreak';
    vi.mocked(isNativeWindowsShell).mockReturnValue(true);

    try {
      await expect(runClaude('/tmp', [], 'sid')).rejects.toThrow(
        'Native Windows tmux command values cannot contain NUL, CR, or LF characters',
      );
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
      if (savedApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = savedApiKey;
    }
  });

  it('keeps POSIX preflight commands on MSYS2 Windows shells', () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    process.env.CLAUDE_CONFIG_DIR = '/custom/config';
    vi.mocked(isNativeWindowsShell).mockReturnValue(false);

    runClaude('/tmp', ['--print-system-prompt', 'hello world'], 'sid');

    const rawCommand = vi.mocked(wrapWithLoginShell).mock.calls[0][0];
    expect(rawCommand).toContain("export CLAUDE_CONFIG_DIR='/custom/config';");
    expect(rawCommand).toContain('sleep 0.3');
    expect(rawCommand).toContain("perl -e 'use POSIX;tcflush(0,TCIFLUSH)' 2>/dev/null;");

    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  });
});

// ---------------------------------------------------------------------------
// hasMadmaxFlag
// ---------------------------------------------------------------------------
describe('hasMadmaxFlag', () => {
  it('detects --madmax', () => {
    expect(hasMadmaxFlag(['--madmax'])).toBe(true);
  });

  it('detects --yolo', () => {
    expect(hasMadmaxFlag(['--yolo'])).toBe(true);
  });

  it('detects --madmax mixed with other args', () => {
    expect(hasMadmaxFlag(['--print', '--madmax', 'hello'])).toBe(true);
  });

  it('returns false when neither flag is present', () => {
    expect(hasMadmaxFlag(['--print', '--dangerously-skip-permissions'])).toBe(false);
  });

  it('returns false for empty args', () => {
    expect(hasMadmaxFlag([])).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// runClaude — --madmax on macOS forces tmux
// ---------------------------------------------------------------------------
describe('runClaude — --madmax on macOS forces tmux', () => {
  let processExitSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;
  const savedTmux = process.env.TMUX;
  const savedTmuxPane = process.env.TMUX_PANE;
  const originalPlatform = process.platform;

  beforeEach(() => {
    vi.resetAllMocks();
    processExitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    stderrSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    (execFileSync as ReturnType<typeof vi.fn>).mockReturnValue(Buffer.from(''));
    delete process.env.TMUX;
  });

  afterEach(() => {
    processExitSpy.mockRestore();
    stderrSpy.mockRestore();
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    if (savedTmux !== undefined) {
      process.env.TMUX = savedTmux;
    } else {
      delete process.env.TMUX;
    }
    if (savedTmuxPane !== undefined) {
      process.env.TMUX_PANE = savedTmuxPane;
    } else {
      delete process.env.TMUX_PANE;
    }
  });

  it('exits 1 with brew hint when --madmax is used on darwin without tmux', () => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    vi.mocked(isTmuxAvailable).mockReturnValue(false);
    vi.mocked(resolveLaunchPolicy).mockReturnValue('direct');

    runClaude('/tmp', ['--madmax'], 'sid');

    expect(processExitSpy).toHaveBeenCalledWith(1);
    const messages = stderrSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(messages).toContain('--madmax');
    expect(messages).toContain('--yolo');
    expect(messages).toContain('tmux');
    expect(messages).toContain('brew install tmux');
  });

  it('exits 1 with brew hint when --yolo is used on darwin without tmux', () => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    vi.mocked(isTmuxAvailable).mockReturnValue(false);
    vi.mocked(resolveLaunchPolicy).mockReturnValue('direct');

    runClaude('/tmp', ['--yolo'], 'sid');

    expect(processExitSpy).toHaveBeenCalledWith(1);
    const messages = stderrSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(messages).toContain('brew install tmux');
  });

  it('exits 1 if resolver returns "direct" while requireTmux is set', () => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    vi.mocked(isTmuxAvailable).mockReturnValue(true);
    // Even with tmux available, if the resolver returns 'direct' under
    // requireTmux the launcher must exit rather than silently demote.
    vi.mocked(resolveLaunchPolicy).mockReturnValue('direct');

    runClaude('/tmp', ['--madmax'], 'sid');

    expect(processExitSpy).toHaveBeenCalledWith(1);
  });

  it('passes requireTmux=true to resolveLaunchPolicy on darwin --madmax', () => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    vi.mocked(isTmuxAvailable).mockReturnValue(true);
    vi.mocked(resolveLaunchPolicy).mockReturnValue('outside-tmux');

    runClaude('/tmp', ['--madmax'], 'sid');

    expect(resolveLaunchPolicy).toHaveBeenCalledWith(
      process.env,
      ['--madmax'],
      { requireTmux: true },
    );
  });

  it('does not require tmux on darwin without --madmax', () => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    vi.mocked(isTmuxAvailable).mockReturnValue(false);
    vi.mocked(resolveLaunchPolicy).mockReturnValue('direct');

    runClaude('/tmp', [], 'sid');

    expect(processExitSpy).not.toHaveBeenCalledWith(1);
    expect(resolveLaunchPolicy).toHaveBeenCalledWith(
      process.env,
      [],
      { requireTmux: false },
    );
  });

  it('does not require tmux on linux even with --madmax', () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    vi.mocked(isTmuxAvailable).mockReturnValue(false);
    vi.mocked(resolveLaunchPolicy).mockReturnValue('direct');

    runClaude('/tmp', ['--madmax'], 'sid');

    expect(processExitSpy).not.toHaveBeenCalledWith(1);
    expect(resolveLaunchPolicy).toHaveBeenCalledWith(
      process.env,
      ['--madmax'],
      { requireTmux: false },
    );
  });

  it('skips the install check when already inside tmux on darwin --madmax', () => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    process.env.TMUX = '/tmp/tmux-501/default,1234,0';
    process.env.TMUX_PANE = '%0';
    mockValidTmuxPane();
    vi.mocked(isTmuxAvailable).mockReturnValue(false); // would normally fail, but TMUX env wins
    vi.mocked(resolveLaunchPolicy).mockReturnValue('inside-tmux');

    runClaude('/tmp', ['--madmax'], 'sid');

    expect(processExitSpy).not.toHaveBeenCalledWith(1);
    expect(isTmuxAvailable).not.toHaveBeenCalled();
  });

  it('still bypasses tmux for --print even with --madmax on darwin', () => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    vi.mocked(isTmuxAvailable).mockReturnValue(false);

    runClaude('/tmp', ['--madmax', '--print', 'hi'], 'sid');

    expect(processExitSpy).not.toHaveBeenCalledWith(1);
    expect(resolveLaunchPolicy).not.toHaveBeenCalled();
    const claudeCall = vi.mocked(execFileSync).mock.calls.find(([cmd]) => cmd === 'claude');
    expect(claudeCall).toBeDefined();
  });

  it('exits 1 when tmux new-session fails under --madmax (no silent direct)', () => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    vi.mocked(isTmuxAvailable).mockReturnValue(true);
    vi.mocked(resolveLaunchPolicy).mockReturnValue('outside-tmux');
    vi.mocked(tmuxExec).mockImplementation((tmuxArgs: string[]) => {
      if (tmuxArgs[0] === 'new-session') {
        throw new Error('tmux new-session failed');
      }
      return '';
    });

    runClaude('/tmp', ['--madmax'], 'sid');

    expect(processExitSpy).toHaveBeenCalledWith(1);
    const messages = stderrSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(messages).toContain('launching tmux failed');
    const claudeCall = vi.mocked(execFileSync).mock.calls.find(([cmd]) => cmd === 'claude');
    expect(claudeCall).toBeUndefined();
  });

  it('exits 1 when tmux attach + has-session both fail under --madmax', () => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    vi.mocked(isTmuxAvailable).mockReturnValue(true);
    vi.mocked(resolveLaunchPolicy).mockReturnValue('outside-tmux');
    vi.mocked(tmuxExec).mockImplementation((tmuxArgs: string[]) => {
      if (tmuxArgs[0] === 'attach-session' || tmuxArgs[0] === 'has-session') {
        throw new Error(`tmux ${tmuxArgs[0]} failed`);
      }
      return '';
    });

    runClaude('/tmp', ['--madmax'], 'sid');

    expect(processExitSpy).toHaveBeenCalledWith(1);
    const messages = stderrSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(messages).toContain('launching tmux failed');
    const claudeCall = vi.mocked(execFileSync).mock.calls.find(([cmd]) => cmd === 'claude');
    expect(claudeCall).toBeUndefined();
  });

  it('exits 1 when tmux attach fails under --madmax even if detached session exists', () => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    vi.mocked(isTmuxAvailable).mockReturnValue(true);
    vi.mocked(resolveLaunchPolicy).mockReturnValue('outside-tmux');
    vi.mocked(tmuxExec).mockImplementation((tmuxArgs: string[]) => {
      if (tmuxArgs[0] === 'attach-session') {
        throw new Error('tmux attach-session failed');
      }
      return '';
    });

    runClaude('/tmp', ['--madmax'], 'sid');

    expect(processExitSpy).toHaveBeenCalledWith(1);
    const messages = stderrSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
    expect(messages).toContain('launching tmux failed');
    const tmuxCalls = vi.mocked(tmuxExec).mock.calls.map(([tmuxArgs]) => tmuxArgs[0]);
    expect(tmuxCalls).toContain('attach-session');
    expect(tmuxCalls).not.toContain('has-session');
    const claudeCall = vi.mocked(execFileSync).mock.calls.find(([cmd]) => cmd === 'claude');
    expect(claudeCall).toBeUndefined();
  });

  it('preserves the existing direct fallback when tmux new-session fails WITHOUT --madmax', () => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    vi.mocked(isTmuxAvailable).mockReturnValue(true);
    vi.mocked(resolveLaunchPolicy).mockReturnValue('outside-tmux');
    vi.mocked(tmuxExec).mockImplementation((tmuxArgs: string[]) => {
      if (tmuxArgs[0] === 'new-session') {
        throw new Error('tmux new-session failed');
      }
      return '';
    });

    runClaude('/tmp', [], 'sid');

    // No --madmax: existing behavior preserved (direct path runs, no exit-1).
    expect(processExitSpy).not.toHaveBeenCalledWith(1);
    const claudeCall = vi.mocked(execFileSync).mock.calls.find(([cmd]) => cmd === 'claude');
    expect(claudeCall).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Review findings: --madmax tmux gate, secret env forwarding, profile
// .claude.json source, symlinked mirror sources, --notify override and
// stale runtime mcpServers.
// ---------------------------------------------------------------------------
describe('launch review findings', () => {
  const savedEnvKeys = [
    'HOME',
    'USERPROFILE',
    'CLAUDECODE',
    'CLAUDE_CONFIG_DIR',
    'CLAUDE_MCP_CONFIG_PATH',
    'TMUX',
    'OMC_TEAM_MULTIPLEXER',
    'OMC_NOTIFY',
    'HTTPS_PROXY',
  ] as const;
  const savedEnv: Record<string, string | undefined> = {};
  const originalPlatform = process.platform;
  let tempRoot: string;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    for (const key of savedEnvKeys) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    tempRoot = mkdtempSync(join(tmpdir(), 'omc-launch-review-'));
    process.env.HOME = join(tempRoot, 'home');
    process.env.USERPROFILE = join(tempRoot, 'home');
    process.env.OMC_TEAM_MULTIPLEXER = 'tmux';
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(execFileSync).mockReturnValue(Buffer.from(''));
    // Earlier tests in this file launch claude directly; drop their recorded calls.
    vi.mocked(execFileSync).mockClear();
    vi.mocked(isClaudeAvailable).mockReturnValue(true);
    vi.mocked(isTmuxAvailable).mockReturnValue(true);
    vi.mocked(resolveLaunchPolicy).mockReturnValue('direct');
  });

  afterEach(() => {
    exitSpy.mockRestore();
    errorSpy.mockRestore();
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    for (const key of savedEnvKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it('requires tmux for --madmax on darwin before the flag is normalized away', async () => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    vi.mocked(isTmuxAvailable).mockReturnValue(false);

    await launchCommand(['--madmax']);

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(vi.mocked(execFileSync).mock.calls.find(([cmd]) => cmd === 'claude')).toBeUndefined();
  });

  it.each([
    'OMC_DISCORD_WEBHOOK_URL',
    'OMC_SLACK_WEBHOOK_URL',
    'ANTHROPIC_CUSTOM_HEADERS',
    'OMC_WEBHOOK_SECRET_V2',
    'ANTHROPIC_API_KEY_BACKUP',
  ])('treats %s as sensitive', (name) => {
    expect(isSensitiveTmuxEnvironmentVariable(name)).toBe(true);
  });

  it('keeps benign names and proxies without userinfo out of the sensitive set', () => {
    expect(isSensitiveTmuxEnvironmentVariable('OMC_PROBE_BENIGN')).toBe(false);
    expect(isSensitiveTmuxEnvironmentVariable('HTTPS_PROXY', 'http://proxy.example:3128')).toBe(false);
  });

  it('keeps a proxy value with URL userinfo off the command line', () => {
    process.env.HTTPS_PROXY = 'http://user:pass@proxy.example:3128';

    expect(buildEnvExportPrefix(['HTTPS_PROXY'])).toBe('');
    const transport = buildSensitiveEnvFilePrefix(['HTTPS_PROXY']);
    expect(transport.paths.length).toBeGreaterThan(0);
    transport.cleanup();
  });

  it('keeps a webhook URL off the command line', () => {
    process.env.OMC_DISCORD_WEBHOOK_URL = 'https://discord.example/api/webhooks/1/token-value';

    expect(buildEnvExportPrefix(['OMC_DISCORD_WEBHOOK_URL'])).toBe('');
  });

  it('reads the runtime .claude.json from inside a CLAUDE_CONFIG_DIR profile, not from its parent', () => {
    const profilesDir = join(tempRoot, 'profiles');
    const profileDir = join(profilesDir, 'work');
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(join(profilesDir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'personal-uuid' } }));
    writeFileSync(join(profileDir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'work-uuid' } }));
    writeFileSync(join(profileDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');

    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    const runtimeClaudeJson = JSON.parse(readFileSync(join(runtimeDir, '.claude.json'), 'utf-8')) as {
      oauthAccount?: { accountUuid?: string };
    };

    expect(runtimeClaudeJson.oauthAccount?.accountUuid).toBe('work-uuid');
  });

  it('mirrors a symlinked skills directory when symlink creation fails', async () => {
    const configDir = join(tempRoot, '.claude');
    const realSkills = join(tempRoot, 'real-skills');
    mkdirSync(configDir, { recursive: true });
    mkdirSync(realSkills, { recursive: true });
    writeFileSync(join(realSkills, 'alpha.md'), '# Alpha');
    symlinkSync(realSkills, join(configDir, 'skills'), 'dir');
    writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');

    vi.resetModules();
    const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    vi.doMock('fs', () => ({
      ...actualFs,
      symlinkSync: vi.fn(() => {
        throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      }),
    }));

    try {
      const { prepareOmcLaunchConfigDir: prepareWithFailedSymlink } = await import('../launch.js');
      const runtimeDir = prepareWithFailedSymlink(configDir);
      expect(lstatSync(join(runtimeDir, 'skills')).isSymbolicLink()).toBe(false);
      expect(readFileSync(join(runtimeDir, 'skills', 'alpha.md'), 'utf-8')).toBe('# Alpha');
    } finally {
      vi.doUnmock('fs');
      vi.resetModules();
    }
  });

  it('copies a nested symlink as a link in the symlink fallback instead of following it', async () => {
    const configDir = join(tempRoot, '.claude');
    const realSkills = join(tempRoot, 'real-skills');
    mkdirSync(configDir, { recursive: true });
    mkdirSync(realSkills, { recursive: true });
    writeFileSync(join(realSkills, 'alpha.md'), '# Alpha');
    symlinkSync('.', join(realSkills, 'loop'), 'dir');
    symlinkSync(realSkills, join(configDir, 'skills'), 'dir');
    writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');

    vi.resetModules();
    const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    vi.doMock('fs', () => ({
      ...actualFs,
      symlinkSync: vi.fn(() => {
        throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      }),
    }));

    try {
      const { prepareOmcLaunchConfigDir: prepareWithFailedSymlink } = await import('../launch.js');
      const runtimeDir = prepareWithFailedSymlink(configDir);
      expect(lstatSync(join(runtimeDir, 'skills')).isSymbolicLink()).toBe(false);
      expect(readFileSync(join(runtimeDir, 'skills', 'alpha.md'), 'utf-8')).toBe('# Alpha');
      expect(lstatSync(join(runtimeDir, 'skills', 'loop')).isSymbolicLink()).toBe(true);
    } finally {
      vi.doUnmock('fs');
      vi.resetModules();
    }
  });

  it('lets bare --notify re-enable notifications after --notify false', () => {
    const result = extractNotifyFlag(['--notify', 'false', '--notify']);

    expect(result.notifyEnabled).toBe(true);
    expect(result.remainingArgs).toEqual([]);
  });

  it('overrides an inherited OMC_NOTIFY=0 when --notify true is passed', async () => {
    process.env.OMC_NOTIFY = '0';

    await launchCommand(['--notify', 'true', '--print']);

    expect(process.env.OMC_NOTIFY).toBe('1');
  });

  it('keeps an inherited OMC_NOTIFY=0 when --notify is absent', async () => {
    process.env.OMC_NOTIFY = '0';

    await launchCommand(['--print']);

    expect(process.env.OMC_NOTIFY).toBe('0');
  });

  it('keeps runtime mcpServers when the source .claude.json is invalid or absent, and drops them once it defines none', () => {
    const configDir = join(tempRoot, '.claude');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');
    writeFileSync(join(configDir, '.claude.json'), JSON.stringify({ mcpServers: { exa: { command: 'node' } } }));
    const runtimeClaudeJsonPath = join(prepareOmcLaunchConfigDir(configDir), '.claude.json');
    expect(JSON.parse(readFileSync(runtimeClaudeJsonPath, 'utf-8')).mcpServers).toHaveProperty('exa');

    writeFileSync(join(configDir, '.claude.json'), '{not json');
    prepareOmcLaunchConfigDir(configDir);
    expect(JSON.parse(readFileSync(runtimeClaudeJsonPath, 'utf-8')).mcpServers).toHaveProperty('exa');

    rmSync(join(configDir, '.claude.json'));
    prepareOmcLaunchConfigDir(configDir);
    expect(JSON.parse(readFileSync(runtimeClaudeJsonPath, 'utf-8')).mcpServers).toHaveProperty('exa');

    // A readable source without mcpServers removes the server the last start took from it (commit 83b5be7cb5).
    writeFileSync(join(configDir, '.claude.json'), JSON.stringify({ numStartups: 1 }));
    prepareOmcLaunchConfigDir(configDir);
    expect(JSON.parse(readFileSync(runtimeClaudeJsonPath, 'utf-8')).mcpServers).not.toHaveProperty('exa');
  });
});
