/**
 * `omc recover`: list and resume the sessions a restart interrupted.
 *
 * A resume starts `claude --resume <sid>` in a detached tmux session in the cwd the session ran in. The host does not
 * restore the plugin dir or the bypass-permissions mode on resume, so the plugin dir is passed again here and the bypass
 * flag only with --allow-bypass. A session resumed three times within five minutes is not resumed again (exit 3).
 */

import { existsSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import {
  appendJsonLine,
  bootTimeNow,
  globalStateRoot,
  readJsonLinesFile,
  resumeLogPath,
} from '../../../scripts/lib/session-recover.mjs';
import { type ProcessLookup, type RecoverCandidate, type SessionScan, scanSessions } from '../../features/session-recovery/scan.js';
import { getDefaultClaudeConfigDir } from '../../utils/config-dir.js';
import {
  buildTmuxShellCommandWithEnv,
  isClaudeAvailable,
  isNativeWindowsShell,
  isTmuxAvailable,
  tmuxExec,
  wrapWithLoginShell,
} from '../tmux-utils.js';
import { takeLoadedSwitches } from '../settings-env.js';

export const RESUME_WINDOW_MS = 5 * 60_000;
export const RESUMES_PER_WINDOW = 3;
export const DEFAULT_MAX_RESUMES = 10;
export const DEFAULT_RESUME_PROMPT = 'Check the state of the active mode and continue. Before repeating a push or a send, check whether its effect already happened (the remote branch, the sent message); do not repeat work that is already finished.';

type Out = (line: string) => void;

export interface ScanSettings {
  globalRoot?: string;
  bootTime?: number;
  processInfo?: ProcessLookup;
}

export interface ResumeOptions extends ScanSettings {
  max?: number;
  prompt?: string;
  allowBypass?: boolean;
  dryRun?: boolean;
}

function settings(options: ScanSettings): { globalRoot: string; bootTime: number } {
  const bootOverride = Number(process.env.OMC_RECOVER_BOOT_TIME);
  return {
    globalRoot: options.globalRoot ?? globalStateRoot(),
    bootTime: options.bootTime ?? (Number.isFinite(bootOverride) && bootOverride > 0 ? bootOverride : bootTimeNow()),
  };
}

function scanAll(options: ScanSettings): SessionScan {
  const { globalRoot, bootTime } = settings(options);
  return scanSessions({ globalRoot, bootTime, processInfo: options.processInfo });
}

export async function recoverListCommand(options: ScanSettings & { json?: boolean } = {}, out: Out = console.log): Promise<number> {
  const { candidates, unknown } = scanAll(options);
  if (options.json) {
    out(JSON.stringify(candidates));
    return 0;
  }
  if (candidates.length === 0 && unknown.length === 0) out('no interrupted sessions');
  for (const candidate of candidates) out(`${candidate.sessionId}  ${candidate.kind}  ${candidate.reason}  ${candidate.cwd}`);
  // The host of these could not be read this time, so their state is unknown. Neither resume nor auto touches them.
  for (const session of unknown) out(`${session.sessionId}  unknown  host-unreadable  ${session.cwd}`);
  return 0;
}

/**
 * The plugin folder of the saved config directory (the default one when none is saved) is found again by the host; any other saved
 * plugin root is passed explicitly.
 */
/** The path with its links resolved; a path that does not exist is only resolved. */
function realOrResolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Both paths are compared as written and with their links resolved: `omc launch` links the plugins folder of its config dir into the host's. */
export function isHostPluginDir(root: string, configDir: string | null): boolean {
  const hostPlugins = join(configDir ?? getDefaultClaudeConfigDir(), 'plugins');
  const within = (target: string, dir: string): boolean => target === dir || target.startsWith(`${dir}${sep}`);
  return within(resolve(root), resolve(hostPlugins)) || within(realOrResolved(root), realOrResolved(hostPlugins));
}

function sessionName(sid: string): string {
  return `omc-recover-${sid.replace(/[^A-Za-z0-9]/g, '').slice(0, 8)}`;
}

function resumesWithin(globalRoot: string, sid: string, nowMs: number): number {
  return readJsonLinesFile(resumeLogPath(globalRoot)).filter((row) => {
    const entry = row as { sessionId?: unknown; event?: unknown; ts?: unknown };
    return entry.sessionId === sid
      && entry.event === 'resume'
      && typeof entry.ts === 'string'
      && nowMs - Date.parse(entry.ts) < RESUME_WINDOW_MS;
  }).length;
}

/**
 * The command a resumed session runs in its tmux pane. On native Windows the command starts with
 * `set "NoDefaultCurrentDirectoryInExePath=1" && `, as `omc launch` does, so cmd does not find claude in the working directory.
 * The unset of a saved-config variable is joined with `&`: `set "X="` reports an error in cmd when X is not set, and `&&` would
 * stop the chain before claude starts. The whole command then goes through the cmd wrapper, because the pane shell may be
 * PowerShell. POSIX is unchanged.
 */
function buildResumeCommand(argv: string[], env: Record<string, string>, unsetNames: string[]): string {
  if (!isNativeWindowsShell()) return buildTmuxShellCommandWithEnv('claude', argv, env, unsetNames);
  const securityPrefix = 'set "NoDefaultCurrentDirectoryInExePath=1" && ';
  const unsetPrefix = unsetNames.map((name) => `set "${name}=" & `).join('');
  return wrapWithLoginShell(`${securityPrefix}${unsetPrefix}${buildTmuxShellCommandWithEnv('claude', argv, env)}`);
}

function resumeOne(
  sid: string,
  candidate: RecoverCandidate | undefined,
  unknown: boolean,
  globalRoot: string,
  options: ResumeOptions,
  out: Out,
): number {
  if (!candidate) {
    out(unknown ? `${sid}: host could not be read; not resumed` : `${sid}: not an interrupted session`);
    return 2;
  }
  if (candidate.kind === 'degraded_history') {
    out(`${sid}: degraded_history (transcript missing or unreadable); not resumed`);
    return 2;
  }
  if (!existsSync(candidate.cwd)) {
    out(`${sid}: saved cwd ${candidate.cwd} does not exist; not resumed`);
    return 2;
  }

  const argv = ['--resume', sid];
  if (candidate.pluginRoot && !isHostPluginDir(candidate.pluginRoot, candidate.configDir)) argv.push('--plugin-dir', candidate.pluginRoot);
  if (candidate.permissionMode === 'bypassPermissions') {
    if (options.allowBypass) argv.push('--dangerously-skip-permissions');
    else out(`${sid}: permission mode not restored (bypassPermissions); pass --allow-bypass to pass the skip flag`);
  } else if (candidate.permissionMode === null) {
    out(`${sid}: permission mode not recorded; resumed in the default mode`);
  }
  argv.push(options.prompt ?? DEFAULT_RESUME_PROMPT);
  // OMC_RECOVER=1 in the tmux session: the resumed session records its host again, so the next interruption can be found.
  const tmuxEnv: Record<string, string> = { OMC_RECOVER: '1' };
  if (candidate.configDir) tmuxEnv.CLAUDE_CONFIG_DIR = candidate.configDir;
  // Without a saved config dir the session uses ~/.claude: a CLAUDE_CONFIG_DIR inherited from the tmux server or from omc is removed.
  const command = buildResumeCommand(argv, tmuxEnv, candidate.configDir ? [] : ['CLAUDE_CONFIG_DIR']);
  if (options.dryRun) {
    out(`${sid}: ${command}`);
    return 0;
  }

  if (resumesWithin(globalRoot, sid, Date.now()) >= RESUMES_PER_WINDOW) {
    appendJsonLine(resumeLogPath(globalRoot), { ts: new Date().toISOString(), sessionId: sid, event: 'operator_required' });
    out(`${sid}: resumed ${RESUMES_PER_WINDOW} times in five minutes; operator required`);
    return 3;
  }

  // A tmux server started here takes its environment from this process: the switches loaded from the default folder stay out of it.
  takeLoadedSwitches();
  try {
    tmuxExec(['new-session', '-d', '-s', sessionName(sid), '-c', candidate.cwd, command], { stripTmux: true });
  } catch (error) {
    out(`${sid}: tmux did not start the session: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  appendJsonLine(resumeLogPath(globalRoot), { ts: new Date().toISOString(), sessionId: sid, event: 'resume' });
  out(`${sid}: resumed in tmux session ${sessionName(sid)} (cwd ${candidate.cwd})`);
  return 0;
}

export async function recoverResumeCommand(sids: string[], options: ResumeOptions = {}, out: Out = console.log): Promise<number> {
  const { globalRoot, bootTime } = settings(options);
  const max = options.max ?? DEFAULT_MAX_RESUMES;
  for (const sid of sids.slice(max)) out(`${sid}: skipped, over --max ${max}`);

  if (!options.dryRun && (!isTmuxAvailable() || !isClaudeAvailable())) {
    out('omc recover resume needs tmux and claude on PATH');
    return 1;
  }

  const { candidates, unknown } = scanSessions({ globalRoot, bootTime, processInfo: options.processInfo });
  const byId = new Map(candidates.map((candidate) => [candidate.sessionId, candidate]));
  const unknownIds = new Set(unknown.map((session) => session.sessionId));
  let code = 0;
  for (const sid of sids.slice(0, max)) {
    code = Math.max(code, resumeOne(sid, byId.get(sid), unknownIds.has(sid), globalRoot, options, out));
  }
  return code;
}

/** Resumes every session a restart interrupted, after the boot time changed. Needs OMC_RECOVER=1. */
export async function recoverAutoCommand(
  options: ScanSettings & { max?: number; prompt?: string; allowBypass?: boolean } = {},
  out: Out = console.log,
): Promise<number> {
  if (process.env.OMC_RECOVER !== '1') {
    out('omc recover auto needs OMC_RECOVER=1');
    return 1;
  }
  const { candidates, unknown } = scanAll(options);
  // These hosts could not be read this time: nothing is resumed for them, and the operator is told why.
  for (const session of unknown) out(`${session.sessionId}: host could not be read; not resumed`);
  const sids = candidates
    .filter((candidate) => candidate.reason === 'boot-changed' && candidate.kind !== 'degraded_history')
    .map((candidate) => candidate.sessionId);
  if (sids.length === 0) return 0;
  return recoverResumeCommand(sids, options, out);
}
