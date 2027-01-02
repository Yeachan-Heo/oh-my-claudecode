/**
 * tmux utility functions for omc native shell launch
 * Adapted from oh-my-codex patterns for omc
 */

import {
  exec,
  execFile,
  execFileSync,
  execSync,
  spawnSync,
  type ExecFileSyncOptionsWithStringEncoding,
  type ExecSyncOptionsWithStringEncoding,
  type SpawnSyncOptionsWithStringEncoding,
  type SpawnSyncReturns,
} from 'child_process';
import { basename, isAbsolute, win32 as win32Path } from 'path';
import { promisify } from 'util';

// ── tmux environment & execution wrappers ────────────────────────────────────

export interface TmuxExecOptions {
  /** Strip TMUX env var so the command targets the default tmux server.
   *  Default: false — preserves TMUX (targets the current server).
   *  Set to true for OMC-owned background sessions and cross-session scans. */
  stripTmux?: boolean;
}

export function tmuxEnv(): NodeJS.ProcessEnv {
  // Strip both TMUX (real tmux) and PSMUX_SESSION (psmux's drop-in tmux on
  // native Windows). psmux gates `new-session -d` nesting on PSMUX_SESSION,
  // not TMUX, so dropping only TMUX leaves psmux silently no-op'ing detached
  // session creation. See issue #3265.
  const { TMUX: _, PSMUX_SESSION: __, ...env } = process.env;
  return env;
}

function resolveEnv(opts?: TmuxExecOptions): NodeJS.ProcessEnv {
  return opts?.stripTmux ? tmuxEnv() : process.env;
}

interface TmuxCommandInvocation {
  command: string;
  args: string[];
}

function isUnixLikeOnWindows(): boolean {
  if (process.platform !== 'win32') return false;
  // MSYSTEM is the discriminator exported by MSYS2 shells. SYSTEM is a
  // Windows system variable and must not make a real POSIX tmux look native.
  return Boolean(process.env.MSYSTEM?.trim() || process.env.MINGW_PREFIX?.trim());
}

export function isNativeWindowsShell(): boolean {
  return process.platform === 'win32' && !isUnixLikeOnWindows();
}

export function quoteForCmd(arg: string): string {
  assertSafeCmdValue(arg);
  if (arg.length === 0) return '""';
  if (!/[\s"%^&|<>()]/.test(arg)) return arg;
  return `"${arg.replace(/(["%])/g, '$1$1')}"`;
}

export function escapeForCmdSet(value: string): string {
  assertSafeCmdValue(value);
  // The set command is embedded in a command string which is then wrapped in
  // a second cmd /c invocation. Percent signs therefore need one escaping
  // layer here, in addition to quoteForCmd's outer layer.
  return value.replace(/%/g, '%%').replace(/"/g, '""');
}

function assertSafeCmdValue(value: string): void {
  if (/[\0\r\n]/.test(value)) {
    throw new Error('Native Windows tmux command values cannot contain NUL, CR, or LF characters');
  }
}

// -u keeps -p/-F output locale-independent: a non-UTF-8 tmux client prints tabs as '_'.
function tmuxGlobalArgs(): string[] {
  return process.platform === 'win32' ? [] : ['-u'];
}

function tmuxShellCommand(command: string): string {
  return ['tmux', ...tmuxGlobalArgs(), command].join(' ');
}

function resolveTmuxInvocation(args: string[]): TmuxCommandInvocation {
  const resolvedBinary = resolveTmuxBinaryPath();
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolvedBinary)) {
    const comspec = process.env.COMSPEC || 'cmd.exe';
    const commandLine = [quoteForCmd(resolvedBinary), ...args.map(quoteForCmd)].join(' ');
    return {
      command: comspec,
      args: ['/d', '/s', '/c', commandLine],
    };
  }

  return {
    command: resolvedBinary,
    args: [...tmuxGlobalArgs(), ...args],
  };
}

export function tmuxExec(
  args: string[],
  opts?: TmuxExecOptions & Omit<ExecFileSyncOptionsWithStringEncoding, 'env' | 'encoding'> & { encoding?: BufferEncoding },
): string {
  const { stripTmux: _, ...execOpts } = opts ?? {};
  const invocation = resolveTmuxInvocation(args);
  return execFileSync(invocation.command, invocation.args, { encoding: 'utf-8', ...execOpts, env: resolveEnv(opts) });
}

export async function tmuxExecAsync(
  args: string[],
  opts?: TmuxExecOptions & { timeout?: number },
): Promise<{ stdout: string; stderr: string }> {
  const { stripTmux: _, timeout, ...rest } = opts ?? {};
  const invocation = resolveTmuxInvocation(args);
  return promisify(execFile)(invocation.command, invocation.args, {
    encoding: 'utf-8', env: resolveEnv(opts),
    ...(timeout !== undefined ? { timeout } : {}), ...rest,
  });
}

export function tmuxShell(
  command: string,
  opts?: TmuxExecOptions & Omit<ExecSyncOptionsWithStringEncoding, 'env' | 'encoding'> & { encoding?: BufferEncoding },
): string {
  const { stripTmux: _, ...execOpts } = opts ?? {};
  return execSync(tmuxShellCommand(command), { encoding: 'utf-8', ...execOpts, env: resolveEnv(opts) }) as string;
}

export async function tmuxShellAsync(
  command: string,
  opts?: TmuxExecOptions & { timeout?: number },
): Promise<{ stdout: string; stderr: string }> {
  const { stripTmux: _, timeout, ...rest } = opts ?? {};
  return promisify(exec)(tmuxShellCommand(command), {
    encoding: 'utf-8', env: resolveEnv(opts),
    ...(timeout !== undefined ? { timeout } : {}), ...rest,
  });
}

export function tmuxSpawn(
  args: string[],
  opts?: TmuxExecOptions & Omit<SpawnSyncOptionsWithStringEncoding, 'env' | 'encoding'> & { encoding?: BufferEncoding },
): SpawnSyncReturns<string> {
  const { stripTmux: _, ...spawnOpts } = opts ?? {};
  const invocation = resolveTmuxInvocation(args);
  return spawnSync(invocation.command, invocation.args, { encoding: 'utf-8', ...spawnOpts, env: resolveEnv(opts) });
}

export async function tmuxCmdAsync(
  args: string[],
  opts?: TmuxExecOptions & { timeout?: number },
): Promise<{ stdout: string; stderr: string }> {
  if (args.some(a => a.includes('#{')) && process.platform !== 'win32') {
    const escaped = args.map(a => "'" + a.replace(/'/g, "'\\''" ) + "'").join(' ');
    return tmuxShellAsync(escaped, opts);
  }
  return tmuxExecAsync(args, opts);
}

export type ClaudeLaunchPolicy = 'inside-tmux' | 'outside-tmux' | 'direct';

export interface TmuxPaneSnapshot {
  paneId: string;
  currentCommand: string;
  startCommand: string;
}

function resolveTmuxBinaryPath(): string {
  if (process.platform !== 'win32') {
    return 'tmux';
  }

  try {
    const result = spawnSync('where', ['tmux'], {
      timeout: 5000,
      encoding: 'utf8',
    });
    if (result.status !== 0) return 'tmux';

    const candidates = result.stdout
      ?.split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean) ?? [];
    const first = candidates[0];
    if (first && (isAbsolute(first) || win32Path.isAbsolute(first))) {
      return first;
    }
  } catch {
    // Fall back to plain tmux lookup below.
  }

  return 'tmux';
}

/**
 * Check if tmux is available on the system
 */
export function isTmuxAvailable(): boolean {
  try {
    const resolvedBinary = resolveTmuxBinaryPath();
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolvedBinary)) {
      const comspec = process.env.COMSPEC || 'cmd.exe';
      const result = spawnSync(comspec, ['/d', '/s', '/c', `"${resolvedBinary}" -V`], { timeout: 5000 });
      return result.status === 0;
    }

    if (process.platform === 'win32') {
      const result = spawnSync(resolvedBinary, ['-V'], { timeout: 5000, shell: true });
      return result.status === 0;
    }

    tmuxExec(['-V'], { stripTmux: true, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Check if claude CLI is available on the system
 */
export function isClaudeAvailable(): boolean {
  try {
    if (process.platform === 'win32') {
      const comspec = process.env.COMSPEC || 'cmd.exe';
      const commandLine = ['claude', '--version'].map(quoteForCmd).join(' ');
      const result = spawnSync(comspec, ['/d', '/s', '/c', commandLine], {
        stdio: 'ignore',
        windowsVerbatimArguments: true,
      });
      return result.status === 0;
    } else {
      execFileSync('claude', ['--version'], {
        stdio: 'ignore',
      });
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Options for `resolveLaunchPolicy`. `requireTmux=true` makes
 * CMUX_SURFACE_ID stop demoting to 'direct'. The caller is responsible for
 * gating on platform/flag combinations (e.g. macOS + --madmax).
 */
export interface ResolveLaunchPolicyOptions {
  requireTmux?: boolean;
}

/**
 * Resolve launch policy based on environment and args
 * - inside-tmux: Already in tmux session, split pane for HUD
 * - outside-tmux: Not in tmux, create new session
 * - direct: tmux not available, run directly
 * - direct: print mode requested so stdout can flow to parent process
 */
export function resolveLaunchPolicy(
  env: NodeJS.ProcessEnv = process.env,
  args: string[] = [],
  options: ResolveLaunchPolicyOptions = {},
): ClaudeLaunchPolicy {
  if (args.some((arg) => arg === '--print' || arg === '-p')) {
    return 'direct';
  }
  if (env.TMUX) return 'inside-tmux';
  // Terminal emulators that embed their own multiplexer (e.g. cmux, a
  // Ghostty-based terminal) set CMUX_SURFACE_ID but not TMUX. tmux
  // attach-session fails in these environments because the host PTY is
  // not directly compatible, leaving orphaned detached sessions.
  // Demote to direct unless the caller explicitly requires tmux.
  if (env.CMUX_SURFACE_ID && !options.requireTmux) return 'direct';
  if (!isTmuxAvailable()) {
    return 'direct';
  }
  return 'outside-tmux';
}

/**
 * Build tmux session name from directory, git branch, and UTC timestamp
 * Format: omc-{dir}-{branch}-{utctimestamp}
 * e.g.  omc-myproject-dev-20260221143052
 */
export function buildTmuxSessionName(cwd: string): string {
  const dirToken = sanitizeTmuxToken(basename(cwd));
  let branchToken = 'detached';

  try {
    const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
    if (branch) {
      branchToken = sanitizeTmuxToken(branch);
    }
  } catch {
    // Non-git directory or git unavailable
  }

  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const utcTimestamp =
    `${now.getUTCFullYear()}` +
    `${pad(now.getUTCMonth() + 1)}` +
    `${pad(now.getUTCDate())}` +
    `${pad(now.getUTCHours())}` +
    `${pad(now.getUTCMinutes())}` +
    `${pad(now.getUTCSeconds())}`;

  const name = `omc-${dirToken}-${branchToken}-${utcTimestamp}`;
  return name.length > 120 ? name.slice(0, 120) : name;
}

/**
 * Sanitize string for use in tmux session/window names
 * Lowercase, alphanumeric + hyphens only
 */
export function sanitizeTmuxToken(value: string): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'unknown';
}

/**
 * Build shell command string for tmux with proper quoting
 */
export function buildTmuxShellCommand(command: string, args: string[]): string {
  if (isNativeWindowsShell()) {
    return [command, ...args].map(quoteForCmd).join(' ');
  }
  return [quoteShellArg(command), ...args.map(quoteShellArg)].join(' ');
}

export function buildTmuxShellCommandWithEnv(
  command: string,
  args: string[],
  envVars: Record<string, string>,
  unsetVars: string[] = [],
): string {
  const envEntries = Object.entries(envVars);
  if (envEntries.length === 0 && unsetVars.length === 0) {
    return buildTmuxShellCommand(command, args);
  }

  if (isNativeWindowsShell()) {
    const envPrefix = [
      ...unsetVars.map((key) => `set "${key}="`),
      ...envEntries.map(([key, value]) => `set "${key}=${escapeForCmdSet(value)}"`),
    ].join(' && ');
    return `${envPrefix} && ${buildTmuxShellCommand(command, args)}`;
  }

  return buildTmuxShellCommand(
    'env',
    [...unsetVars.flatMap((key) => ['-u', key]), ...envEntries.map(([key, value]) => `${key}=${value}`), command, ...args],
  );
}

/**
 * Wrap a command string in the user's login shell with RC file sourcing.
 * Ensures PATH and other environment setup from .bashrc/.zshrc is available
 * when tmux spawns new sessions or panes with a command argument.
 *
 * tmux new-session / split-window run commands via a non-login, non-interactive
 * shell, so tools installed via nvm, pyenv, conda, etc. are invisible.
 * This wrapper starts a login shell (`-lc`) and explicitly sources the RC file.
 *
 * `unsetNames` are removed from the inherited environment before the shell starts,
 * so values the RC files set under the same names survive. Windows callers pass none.
 * `env` supplies SHELL, HOME and COMSPEC; it defaults to this process's environment.
 */
export function wrapWithLoginShell(
  command: string,
  unsetNames: string[] = [],
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (isNativeWindowsShell()) {
    const comspec = env.COMSPEC || 'cmd.exe';
    return `${quoteForCmd(comspec)} /d /s /c ${quoteForCmd(command)}`;
  }

  const shell = env.SHELL || '/bin/sh';
  const shellName = basename(shell).replace(/\.(exe|cmd|bat)$/i, '');
  const rcFile = env.HOME ? `${env.HOME}/.${shellName}rc` : '';
  const sourcePrefix = rcFile
    ? `[ -f ${quoteShellArg(rcFile)} ] && . ${quoteShellArg(rcFile)}; `
    : '';
  const unsetPrefix = unsetNames.map((name) => `-u ${quoteShellArg(name)} `).join('');
  const envPrefix = unsetPrefix ? `env ${unsetPrefix}` : '';
  return `exec ${envPrefix}${quoteShellArg(shell)} -lc ${quoteShellArg(`${sourcePrefix}${command}`)}`;
}

/**
 * Quote shell argument for safe shell execution
 * Uses single quotes with proper escaping
 */
export function quoteShellArg(value: string): string {
  return `'${value.replace(/'/g, `'\"'\"'`)}'`;
}

/**
 * Parse tmux pane list output into structured data
 */
export function parseTmuxPaneSnapshot(output: string): TmuxPaneSnapshot[] {
  return output
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [paneId = '', currentCommand = '', ...startCommandParts] = line.split('\t');
      return {
        paneId: paneId.trim(),
        currentCommand: currentCommand.trim(),
        startCommand: startCommandParts.join('\t').trim(),
      };
    })
    .filter((pane) => pane.paneId.startsWith('%'));
}

/**
 * Check if pane is running a HUD watch command
 */
export function isHudWatchPane(pane: TmuxPaneSnapshot): boolean {
  const command = `${pane.startCommand} ${pane.currentCommand}`.toLowerCase();
  return /\bhud\b/.test(command)
    && /--watch\b/.test(command)
    && (/\bomc(?:\.js)?\b/.test(command) || /\bnode\b/.test(command));
}

/**
 * Find HUD watch pane IDs in current window
 */
export function findHudWatchPaneIds(panes: TmuxPaneSnapshot[], currentPaneId?: string): string[] {
  return panes
    .filter((pane) => pane.paneId !== currentPaneId)
    .filter((pane) => isHudWatchPane(pane))
    .map((pane) => pane.paneId);
}

/**
 * List HUD watch panes in current tmux window
 */
export function listHudWatchPaneIdsInCurrentWindow(currentPaneId?: string): string[] {
  try {
    const output = tmuxExec(
      ['list-panes', '-F', '#{pane_id}\t#{pane_current_command}\t#{pane_start_command}'],
    );
    return findHudWatchPaneIds(parseTmuxPaneSnapshot(output), currentPaneId);
  } catch {
    return [];
  }
}

/**
 * Create HUD watch pane in current window
 * Returns pane ID or null on failure
 */
export function createHudWatchPane(cwd: string, hudCmd: string): string | null {
  try {
    const wrappedCmd = wrapWithLoginShell(hudCmd);
    const output = tmuxExec(
      ['split-window', '-v', '-l', '4', '-d', '-c', cwd, '-P', '-F', '#{pane_id}', wrappedCmd],
    );
    const paneId = output.split('\n')[0]?.trim() || '';
    return paneId.startsWith('%') ? paneId : null;
  } catch {
    return null;
  }
}

/**
 * Kill tmux pane by ID
 */
export function killTmuxPane(paneId: string): void {
  if (!paneId.startsWith('%')) return;
  try {
    tmuxExec(['kill-pane', '-t', paneId], { stdio: 'ignore' });
  } catch {
    // Pane may already be gone; ignore
  }
}
