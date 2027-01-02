/**
 * `omc mcp stale --restart`: an idle interactive session whose MCP server list changed is closed with `/exit` and started
 * again with the same conversation (`--resume <id>`) in its tmux pane. Nothing is killed: a session that does not exit in
 * time is left as it is. A session that is busy, has text in its prompt, or is not the last command of its pane is skipped,
 * with the reason.
 *
 * Steps of a restart: S1 plan (reads only); S2 start file; S3 the pane lock, the plan read again, remain-on-exit on when the
 * pane is respawned; S4 `/exit` and Enter, each sent only while the pane is alive, out of any mode and not synchronized;
 * S5 wait for the process to end; S6 the pane is free; S7 start; S8 confirmation; S9 remain-on-exit put back.
 */

import { execFile } from 'node:child_process';
import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, normalize, parse, sep } from 'node:path';
import { promisify } from 'node:util';
import { locationOf, readHost, rowSessionId } from '../features/attention/index.js';
import { providerRunningInPaneAsync } from '../features/rate-limit-wait/tmux-detector.js';
import { assignTrees, readProcessTable, type ProcessRow } from '../platform/process-table.js';
import { isProcessAlive } from '../platform/process-utils.js';
import { inputFieldIsExactly, readPaneInputField, type PaneInputField } from '../team/pane-input-field.js';
import { PANE_INPUT_BUSY, withPaneInputLock } from '../team/pane-input-lock.js';
import { teamOmcRoot } from '../team/state-paths.js';
import { encodeProjectPath } from '../utils/encode-project-path.js';
import { isRecord } from '../../scripts/lib/mcp-config.mjs';
import {
  manualResumeCommand,
  readSessionEnvironment,
  writeRestartLauncher,
  type RestartLauncher,
} from './mcp-restart-launcher.js';
import { tmuxExecAsync } from './tmux-utils.js';

export type RestartOutcome = 'restarted' | 'would-restart' | 'skipped' | 'left' | 'not-restarted';

/** A stale session with what a restart needs, read from the host row and the record of its start. */
export interface RestartCandidate {
  sessionId: string;
  pid: number;
  /** The directory the session started in, from its record. */
  cwd: string;
  status: string | null;
  kind: string | null;
  /** A changed server that a restart takes effect for (user, local or project). */
  restartable: boolean;
  /** Only plugin servers differ: /reload-plugins applies them. */
  pluginsOnly: boolean;
  tmuxPane: string | null;
  tmuxSocket: string | null;
  /** The config directory the session started with, from its record; null when the record has none. */
  configDir: string | null;
  /** The names of the variables the session started with, from its record, never their values; null when the record has none. */
  envNames: string[] | null;
}

export interface RestartResult {
  session_id: string;
  pane: string | null;
  outcome: RestartOutcome;
  /** Empty when the outcome needs no reason. */
  reason: string;
}

/** The waits of a restart. The defaults are the limits the restart is specified with; tests shorten them. */
export interface RestartTiming {
  /** S5: how long the session may take to end after `/exit`. */
  exitWaitMs: number;
  /** S6: how long the pane may take to be free. */
  shellWaitMs: number;
  /** S8: how long the restarted session may take to show in the host. */
  confirmWaitMs: number;
}

export interface RestartOptions {
  dryRun: boolean;
  env: NodeJS.ProcessEnv;
  timing?: Partial<RestartTiming>;
  /** Aborted by an interrupt: a session that has not sent `/exit` yet is not started. Sessions in progress run to S9. */
  signal?: AbortSignal;
}

type Checked<T> = { skip: string } | { value: T };
type Route = 'respawn' | 'shell';

interface PaneInfo {
  panePid: number;
  dead: boolean;
  inMode: boolean;
  synchronized: boolean;
}

interface PaneState {
  info: PaneInfo;
  table: ReadonlyMap<number, ProcessRow>;
}

interface Plan {
  pane: string;
  socket: string;
  /** `respawn`: Claude is the pane's last command, so the pane closes with it. `shell`: Claude runs in an interactive shell. */
  route: Route;
  /** The shells between Claude and the pane that can hold a prompt, the pane's own shell last: a `shell` route is at its prompt when one of them holds the terminal. */
  shells: number[];
  /** The flags of the session that a restart keeps, without the conversation and the start. */
  flags: string[];
  program: string;
  env: Record<string, string>;
  /** The command that resumes the session by hand, for the reasons given after `/exit`. */
  manual: string;
  /** Names of the variables the new session does not get, without their values. */
  omitted: string[];
}

const MAX_PARALLEL = 3;
const LOCK_WAIT_MS = 5_000;
const FIELD_WAIT_MS = 2_000;
const POLL_MS = 250;
const FIELD_POLL_MS = 100;
const CONFIRM_POLL_MS = 1_000;
const TMUX_TIMEOUT_MS = 3_000;
const VERSION_TIMEOUT_MS = 10_000;
const MAX_ANCESTORS = 32;
const DEFAULT_TIMING: RestartTiming = { exitWaitMs: 60_000, shellWaitMs: 60_000, confirmWaitMs: 30_000 };
const BACKGROUND_WORK = 'Background work is running';
const EXIT_TEXT = '/exit';
const PLUGIN_ONLY = 'only plugin servers differ: run /reload-plugins in that session';
const REMOVED_ONLY = 'only removed servers differ: shown, not restarted';
const UNSUPPORTED_PLATFORM = 'restart is not supported on this platform';
const TEAM_WORKER = 'team worker';
/** Set in the environment of every team worker process. */
const TEAM_WORKER_VARIABLE = 'OMC_TEAM_WORKER';
const INTERRUPTED = 'restart interrupted before /exit; left as it is';
const INTERRUPTED_BEFORE_ENTER = 'restart interrupted before Enter';
const NEEDS_TMUX = 'needs tmux 3.1 or newer';
const NOT_FOREGROUND = 'claude is not in the foreground of its pane';
const NOT_LAST = 'claude is not the last command of its pane';
const NO_DIRECTORY = 'the directory of the session is gone';
const NO_PROGRAM = 'claude is not on the PATH of the session';
const PROGRAM_FAILED = 'claude --version does not run';
const NO_TRANSCRIPT = 'the conversation has no message yet';
const START_UNRECORDED = 'its start record has no config directory or variable names, so its environment cannot be checked';
const ACCOUNT_CHANGED = 'the config directory of the session differs from the one at its start';
const VARIABLE_ADDED = 'the session has a variable that its start did not record';
const SUBPROCESS_ENV_SCRUBBED = 'the session scrubs the environment of its hooks, so its start record cannot be checked against its variables';
const NOT_SHELL_ABOVE = 'a script or a program that is not a shell runs above claude in its pane, so claude may not be its last command';
const SHELL_KIND_UNKNOWN = 'the kind of a shell above claude is not known';
/** Pane ids as tmux prints them, and the words a restart types into a shell: only these reach the pane without quoting. */
const PANE_ID = /^%\d+$/;
const SAFE_TYPED = /^[A-Za-z0-9_./-]+$/;
const SHELL_NAMES = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);
/** Linux: the flag of a process forked from its parent that has not exec'd, in field 9 of `/proc/<pid>/stat` (PF_FORKNOEXEC). */
const PF_FORKNOEXEC = 0x40;
/** macOS: the flag of a process that has called exec, in the flags `ps -o flags=` prints (P_EXEC). */
const P_EXEC = 0x4000;

/** Flags kept as they are. */
const KEPT_FLAGS = new Set(['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions']);
/** Flags kept with the single value that follows them (or as `name=value`). */
const KEPT_VALUE_FLAGS = new Set(['--model', '--permission-mode', '--plugin-dir', '--effort', '--agent', '--settings']);
/**
 * Flags that take any number of values. On the command line their values cannot be told apart from the start task, so a
 * session that has one is not restarted.
 */
const VARIADIC_FLAGS = new Set(['--add-dir', '--mcp-config']);
/** Flags dropped: they pick the conversation or start it fresh. */
const DROPPED_FLAGS = new Set(['--continue', '-c', '--fork-session']);
/** Flags dropped with their value. */
const DROPPED_VALUE_FLAGS = new Set(['--resume', '-r', '--session-id']);
const NODE_RUNNERS = new Set(['node', 'bun']);
/**
 * Names the shell sets or removes itself in every session: a restart does not list them as not carried over, and the
 * comparison with the start record does not take them into account.
 */
const SHELL_SET_NAMES = new Set(['PPID', 'SHELLOPTS', 'BASHOPTS', 'BASH_VERSINFO', '_', 'PWD', 'OLDPWD', 'SHLVL']);

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function skip(reason: string): { skip: string } {
  return { skip: reason };
}

function resultOf(candidate: RestartCandidate, pane: string | null, outcome: RestartOutcome, reason = ''): RestartResult {
  return { session_id: candidate.sessionId, pane, outcome, reason };
}

/** The names of the variables the new session does not get, without their values; empty when there are none. */
function omittedNote(names: string[]): string {
  return names.length === 0 ? '' : `not carried over to the new session: ${names.join(', ')}`;
}

/** A reason before `/exit` was sent: the session still runs, so the bare resume command applies only after it ends. */
function withHint(reason: string, candidate: RestartCandidate): string {
  return `${reason}; after that session ends, resume it with: claude --resume ${candidate.sessionId}`;
}

function unsetCommand(plan: Plan): string {
  return `tmux -S '${plan.socket}' set-option -p -u -t ${plan.pane} remain-on-exit`;
}

/**
 * Where the session stands when a restart stops after `/exit`: its old process may still run (`running`), the start was sent
 * (`started`), or the process ended and nothing was started (`ended`).
 */
type Stage = 'running' | 'started' | 'ended';

/**
 * A reason given after `/exit` was sent, with the command that resumes the conversation by hand, in the words of its stage. A
 * second process of the conversation is named only once the first one has ended, or when nothing was started. The option that
 * stays on in a respawned pane is named too.
 */
function afterExit(reason: string, plan: Plan, stage: Stage): string {
  const resume = stage === 'running'
    ? `after that session ends, resume it with: ${plan.manual}`
    : stage === 'started'
      ? `check pane ${plan.pane}; only if Claude is not running there: ${plan.manual}`
      : `restart it by hand: ${plan.manual}`;
  const byHand = `${reason}; ${resume}`;
  return plan.route === 'respawn' ? `${byHand}; remain-on-exit stays on, remove it with: ${unsetCommand(plan)}` : byHand;
}

function tmux(socket: string, args: string[]): Promise<string> {
  return tmuxExecAsync(['-S', socket, ...args], { stripTmux: true, timeout: TMUX_TIMEOUT_MS }).then(({ stdout }) => stdout);
}

/** The flags a restart keeps, from the argument vector of the session. A flag that is not known makes it null. */
export function claudeFlagsOf(argv: string[], exact: boolean): string[] | null {
  const rest = argv.length > 1 && NODE_RUNNERS.has(basename(argv[0])) && !argv[1].startsWith('-')
    ? argv.slice(2)
    : argv.slice(1);
  const flags: string[] = [];
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (!token.startsWith('-')) {
      // The start task, on Linux where each argument is exact. On macOS `ps` joins the arguments, so a task is ambiguous with a value.
      if (!exact) return null;
      continue;
    }
    const equals = token.indexOf('=');
    const name = equals > 0 ? token.slice(0, equals) : token;
    if (VARIADIC_FLAGS.has(name)) return null;
    const next = rest[index + 1];
    const hasNextValue = next !== undefined && !next.startsWith('-');
    if (KEPT_VALUE_FLAGS.has(name)) {
      if (equals > 0) {
        flags.push(token);
        continue;
      }
      if (!hasNextValue) return null;
      flags.push(token, next);
      index += 1;
      continue;
    }
    if (KEPT_FLAGS.has(token)) {
      flags.push(token);
      continue;
    }
    if (DROPPED_FLAGS.has(token)) continue;
    if (DROPPED_VALUE_FLAGS.has(name)) {
      if (equals < 0 && hasNextValue) index += 1;
      continue;
    }
    return null;
  }
  return flags;
}

async function readArgv(pid: number): Promise<string[] | null> {
  if (process.platform === 'linux') {
    try {
      const parts = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
      if (parts[parts.length - 1] === '') parts.pop();
      return parts;
    } catch {
      return null;
    }
  }
  try {
    const { stdout } = await promisify(execFile)('ps', ['-ww', '-o', 'args=', '-p', String(pid)], { encoding: 'utf8', timeout: TMUX_TIMEOUT_MS });
    const line = stdout.trim();
    return line === '' ? null : line.split(/\s+/);
  } catch {
    return null;
  }
}

async function readPane(socket: string, pane: string): Promise<PaneInfo | null> {
  try {
    const line = (await tmux(socket, [
      'display-message', '-p', '-t', pane,
      '#{pane_pid}\t#{pane_dead}\t#{pane_in_mode}\t#{pane_synchronized}',
    ])).replace(/\r?\n$/, '');
    const [pid, dead, inMode, synchronized] = line.split('\t');
    const panePid = Number(pid);
    const flag = (value: string): boolean => value === '0' || value === '1';
    if (!Number.isInteger(panePid) || panePid <= 0 || !flag(dead) || !flag(inMode) || !flag(synchronized)) return null;
    return {
      panePid,
      dead: dead === '1',
      inMode: inMode === '1',
      synchronized: synchronized === '1',
    };
  } catch {
    return null;
  }
}

/** Whether the pane's tmux accepts the pane-scoped options the restart sets: tmux 3.0 does not, 3.1 does. */
async function paneOptionsSupported(socket: string, pane: string): Promise<boolean> {
  try {
    await tmux(socket, ['show-options', '-p', '-q', '-v', '-t', pane, 'remain-on-exit']);
    return true;
  } catch {
    return false;
  }
}

async function readField(socket: string, pane: string): Promise<PaneInputField> {
  try {
    return readPaneInputField(await tmux(socket, ['capture-pane', '-e', '-p', '-t', pane]));
  } catch {
    return { kind: 'unknown' };
  }
}

/** Reads the field until `holds` is true or `ms` has passed; the last field read is returned. */
async function fieldWhen(socket: string, pane: string, holds: (field: PaneInputField) => boolean, ms: number): Promise<PaneInputField> {
  const deadline = Date.now() + ms;
  let field = await readField(socket, pane);
  while (!holds(field) && Date.now() < deadline) {
    await delay(FIELD_POLL_MS);
    field = await readField(socket, pane);
  }
  return field;
}

function fieldReason(field: PaneInputField): string | null {
  if (field.kind === 'unknown') return 'prompt not readable';
  if (field.agent !== 'claude') return 'the pane does not show a claude prompt';
  if (field.kind === 'text') return 'unsent text in the prompt';
  if (field.shell) return 'shell mode is open';
  return null;
}

/** The root of the main checkout when `cwd` is a linked worktree of it; `cwd` itself otherwise. */
function mainRootOf(cwd: string): string {
  const common = locationOf(cwd);
  return basename(common) === '.git' ? dirname(common) : cwd;
}

/**
 * The team role of the pane in the teams under the OMC root of `cwd` or of the main checkout `cwd` is a worktree of (a team
 * worker runs in its own worktree), read with the session's environment. A team state that cannot be read is a reason too.
 */
function teamRoleOf(cwd: string, pane: string, env: Record<string, string>): string | null {
  const roots = new Set([teamOmcRoot(cwd, env), teamOmcRoot(mainRootOf(cwd), env)]);
  try {
    for (const root of roots) {
      const teamsRoot = join(root, 'state', 'team');
      if (!existsSync(teamsRoot)) continue;
      for (const name of readdirSync(teamsRoot)) {
        const configPath = join(teamsRoot, name, 'config.json');
        if (!existsSync(configPath)) continue;
        const config: unknown = JSON.parse(readFileSync(configPath, 'utf8'));
        if (!isRecord(config)) return 'team state unreadable';
        if (config.leader_pane_id === pane) return 'team leader';
        const workers: unknown[] = Array.isArray(config.workers) ? config.workers : [];
        if (workers.some((worker) => isRecord(worker) && worker.pane_id === pane)) return TEAM_WORKER;
      }
    }
    return null;
  } catch {
    return 'team state unreadable';
  }
}

/**
 * Whether the pane can take the restart now: Claude runs in it, the pane is alive, out of any mode and not synchronized, the
 * session is in its process tree, and no other session of the host is in that tree.
 */
async function checkPane(candidate: RestartCandidate, socket: string, pane: string, env: NodeJS.ProcessEnv): Promise<Checked<PaneState>> {
  if ((await providerRunningInPaneAsync(pane, socket)) !== true) return skip('Claude is not running in this pane');
  const info = await readPane(socket, pane);
  if (info === null || info.dead) return skip('the pane is not running');
  if (info.inMode) return skip('the pane is in copy or choose mode');
  if (info.synchronized) return skip('the pane is synchronized with other panes');
  const table = await readProcessTable();
  if (table === null) return skip('the process table cannot be read');
  const tree = assignTrees(table, [{ key: 'pane', pid: info.panePid }]).get('pane') ?? [];
  if (!tree.includes(candidate.pid)) return skip('session is not in this pane');
  const host = await readHost(env);
  if (host.host !== 'ok') return skip('the host did not answer');
  if (host.rows.some((row) => typeof row.pid === 'number' && row.pid !== candidate.pid && tree.includes(row.pid) && isProcessAlive(row.pid))) {
    return skip('another session is in this pane');
  }
  return { value: { info, table } };
}

/** The argument vector of the session. Claude overwrites arguments in its title: an empty element then hides the real ones. */
async function argvOf(candidate: RestartCandidate): Promise<Checked<string[]>> {
  const argv = await readArgv(candidate.pid);
  if (argv === null || argv.includes('') || claudeFlagsOf(argv, process.platform === 'linux') === null) {
    return skip(withHint('the arguments of the session are not known', candidate));
  }
  return { value: argv };
}

/** Whether the process is in the foreground of its terminal: its process group is the terminal's foreground group. */
async function inForeground(pid: number): Promise<boolean> {
  if (process.platform === 'linux') {
    try {
      // The fields after `comm` start at the state: index 2 is pgrp, index 5 is tpgid.
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return fields[2] !== undefined && fields[2] === fields[5];
    } catch {
      return false;
    }
  }
  try {
    const { stdout } = await promisify(execFile)('ps', ['-o', 'pgid=,tpgid=', '-p', String(pid)], { encoding: 'utf8', timeout: TMUX_TIMEOUT_MS });
    const [pgid, tpgid] = stdout.trim().split(/\s+/);
    return pgid !== undefined && pgid === tpgid;
  } catch {
    return false;
  }
}

/**
 * Whether the process was forked from its parent and has not exec'd: a subshell such as `( ... )` runs the shell's own code with
 * no program of its own. Null when the flag cannot be read.
 */
async function forkedWithoutExec(pid: number): Promise<boolean | null> {
  if (process.platform === 'linux') {
    try {
      // The fields after `comm` start at the state, so `flags` (field 9) is the seventh of them.
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const text = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[6];
      if (text === undefined || !/^\d+$/.test(text)) return null;
      return (Number(text) & PF_FORKNOEXEC) !== 0;
    } catch {
      return null;
    }
  }
  try {
    const { stdout } = await promisify(execFile)('ps', ['-o', 'flags=', '-p', String(pid)], { encoding: 'utf8', timeout: TMUX_TIMEOUT_MS });
    const text = stdout.trim();
    if (!/^[0-9a-fA-F]+$/.test(text)) return null;
    return (parseInt(text, 16) & P_EXEC) === 0;
  } catch {
    return null;
  }
}

/** The shell an ancestor is, and the script it runs with `-c` (null for an interactive shell). Null when the process is not a shell. */
function shellOf(argv: string[]): { script: string | null } | null {
  if (argv.length === 0 || !SHELL_NAMES.has(basename(argv[0]).replace(/^-/, ''))) return null;
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index];
    if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg)) return { script: argv[index + 1] ?? '' };
    if (SHELL_VALUE_OPTIONS.has(arg) || SHELL_VALUE_GROUP.test(arg)) {
      index += 1;
      continue;
    }
    // An option, or the `--` that ends them. Any other word is a script file the shell runs, which is not a prompt.
    if (arg.startsWith('-') || arg.startsWith('+')) continue;
    return null;
  }
  return { script: null };
}

/** Long options of a shell that take the next argument as their value, so that argument is not read as a script. */
const SHELL_VALUE_OPTIONS = new Set(['--rcfile', '--init-file']);
/** A group of short options that ends in `o` or `O` (`-o`, `+o`, `-euo`): the next argument is the option's value. */
const SHELL_VALUE_GROUP = /^[-+][a-zA-Z]*[oO]$/;

/** Whether `claude` is the last word of the script and nothing follows it: the pane's shell ends when Claude does. */
function endsWithClaude(script: string): boolean {
  const words = [...script.matchAll(/\bclaude\b/gu)];
  const last = words[words.length - 1];
  if (last === undefined || last.index === undefined) return false;
  return !/[;&|\n]/u.test(script.slice(last.index + last[0].length));
}

/**
 * The shells of a `shell` route that can hold a prompt. A subshell is forked from its shell and has not exec'd: a command the user
 * typed in it runs while the shell above it waits, so it is not a prompt. Null when the kind of a shell is not known.
 */
async function promptShells(shells: number[]): Promise<number[] | null> {
  const prompts: number[] = [];
  for (const shell of shells) {
    const forked = await forkedWithoutExec(shell);
    if (forked === null) return null;
    if (!forked) prompts.push(shell);
  }
  return prompts;
}

/**
 * How the session ends up in its pane. `respawn`: Claude is the pane's process, or each shell between Claude and the pane is
 * a `-c` script that ends with Claude, so the pane closes with the session. `shell`: every ancestor up to the pane is an
 * interactive shell, so the restart command can be typed into the pane's shell once it is at its prompt. Anything else is skipped.
 */
async function routeOf(pid: number, panePid: number, table: ReadonlyMap<number, ProcessRow>): Promise<Checked<{ route: Route; shells: number[] }>> {
  if (pid === panePid) return { value: { route: 'respawn', shells: [] } };
  const between: number[] = [];
  let parent = table.get(pid)?.ppid;
  while (parent !== undefined && parent !== panePid) {
    if (between.length >= MAX_ANCESTORS) return skip(NOT_LAST);
    between.push(parent);
    parent = table.get(parent)?.ppid;
  }
  if (parent !== panePid) return skip(NOT_LAST);
  const shells = [...between, panePid];
  const scripts: (string | null)[] = [];
  for (const ancestor of shells) {
    const argv = await readArgv(ancestor);
    const shell = argv === null ? null : shellOf(argv);
    if (shell === null) return skip(NOT_SHELL_ABOVE);
    scripts.push(shell.script);
  }
  if (scripts.every((script) => script === null)) {
    const prompts = await promptShells(shells);
    return prompts === null ? skip(SHELL_KIND_UNKNOWN) : { value: { route: 'shell', shells: prompts } };
  }
  if (scripts.every((script) => script !== null && endsWithClaude(script))) return { value: { route: 'respawn', shells: [] } };
  return skip(NOT_LAST);
}

/** The claude program on the PATH of the session, as an absolute path, so that a shell alias of the same name does not run instead. */
function claudeProgramOf(env: Record<string, string>): string | null {
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const file = join(dir, 'claude');
    try {
      if (statSync(file).isFile()) {
        accessSync(file, constants.X_OK);
        return file;
      }
    } catch {
      // Not in this directory.
    }
  }
  return null;
}

/** The program the session runs: its own path from the argument vector when it has one, else the claude on the session's PATH. */
function programOf(argv: string[], env: Record<string, string>): string | null {
  if (isAbsolute(argv[0]) && basename(argv[0]) === 'claude') return argv[0];
  if (NODE_RUNNERS.has(basename(argv[0])) && argv.length > 1 && isAbsolute(argv[1]) && basename(argv[1]) === 'claude') return argv[1];
  return claudeProgramOf(env);
}

async function programRuns(program: string, env: Record<string, string>): Promise<boolean> {
  try {
    await promisify(execFile)(program, ['--version'], { encoding: 'utf8', env, timeout: VERSION_TIMEOUT_MS });
    return true;
  } catch {
    return false;
  }
}

function holdsMessage(line: string): boolean {
  try {
    const record: unknown = JSON.parse(line);
    return isRecord(record) && (record.type === 'user' || record.type === 'assistant');
  } catch {
    return false;
  }
}

/** Whether the session's transcript, in the project folder of its directory, holds at least one message. */
function hasTranscript(sessionId: string, cwd: string, env: Record<string, string>): boolean {
  const configDir = env.CLAUDE_CONFIG_DIR?.trim() || join(env.HOME || homedir(), '.claude');
  const file = join(configDir, 'projects', encodeProjectPath(cwd), `${sessionId}.jsonl`);
  try {
    return readFileSync(file, 'utf8').split('\n').some(holdsMessage);
  } catch {
    return false;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Whether Claude Code does not pass this variable to the hooks of a session, so the start record cannot hold it. The variable
 * still reaches the new session.
 */
function notPassedToHooks(name: string): boolean {
  return name.startsWith('OTEL_') || name === 'CLAUDE_CODE_OAUTH_TOKEN';
}

/**
 * Compares the environment of a session, read by `ps` on macOS, with the config directory and the variable names its start
 * recorded. Returns the reason they differ, or null when they do not. The reason names no variable, since a name can be part of
 * a secret. The names the shell sets or removes itself, and those Claude Code does not pass to hooks, are not compared.
 * A session with CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1 has its own reason, since its hooks see a scrubbed environment.
 */
export function environmentMismatchOf(
  session: { env: Record<string, string>; omitted: string[] },
  start: Pick<RestartCandidate, 'configDir' | 'envNames'>,
): string | null {
  if (session.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB === '1') return SUBPROCESS_ENV_SCRUBBED;
  if (start.configDir === null || start.envNames === null) return START_UNRECORDED;
  if (accountDirOf(session.env) !== directoryOf(start.configDir)) return ACCOUNT_CHANGED;
  const recorded = new Set(start.envNames);
  for (const name of [...Object.keys(session.env), ...session.omitted]) {
    if (!recorded.has(name) && !SHELL_SET_NAMES.has(name) && !notPassedToHooks(name)) return VARIABLE_ADDED;
  }
  return null;
}

/** A directory as `getClaudeConfigDir` returns it: normalized, with no trailing separator unless it is a root. */
function directoryOf(path: string): string {
  const normal = normalize(path);
  if (!normal.endsWith(sep)) return normal;
  return normal === parse(normal).root ? normal : normal.slice(0, -1);
}

/** The config directory of a session with this environment, resolved as `getClaudeConfigDir` resolves it. */
function accountDirOf(env: NodeJS.ProcessEnv): string {
  const home = env.HOME || homedir();
  const configured = env.CLAUDE_CONFIG_DIR?.trim() || env.OMC_CLAUDE_CONFIG_DIR?.trim();
  if (!configured) return directoryOf(join(home, '.claude'));
  if (configured === '~') return directoryOf(home);
  if (configured.startsWith('~/') || configured.startsWith('~\\')) return directoryOf(join(home, configured.slice(2)));
  return directoryOf(configured);
}

/**
 * Every check that reads only: nothing is typed and no option of the pane changes. The same checks run again under the pane
 * lock, before `/exit`.
 */
async function planOf(candidate: RestartCandidate, options: RestartOptions): Promise<Checked<Plan>> {
  if (process.platform !== 'linux' && process.platform !== 'darwin') return skip(UNSUPPORTED_PLATFORM);
  if (candidate.tmuxPane === null || candidate.tmuxSocket === null) return skip('no tmux pane recorded');
  const pane = candidate.tmuxPane;
  const socket = candidate.tmuxSocket;
  if (!PANE_ID.test(pane)) return skip('the tmux pane recorded is not a pane id');
  if (!candidate.restartable) return skip(candidate.pluginsOnly ? PLUGIN_ONLY : REMOVED_ONLY);
  if (candidate.kind !== 'interactive') return skip('not an interactive session');
  if (candidate.status !== 'idle') return skip(`session is ${candidate.status ?? 'unknown'}`);
  if (!isDirectory(candidate.cwd)) return skip(NO_DIRECTORY);
  const checked = await checkPane(candidate, socket, pane, options.env);
  if ('skip' in checked) return checked;
  if (!(await paneOptionsSupported(socket, pane))) return skip(NEEDS_TMUX);
  const argv = await argvOf(candidate);
  if ('skip' in argv) return argv;
  const sessionEnv = await readSessionEnvironment(candidate.pid, pane);
  if (!sessionEnv.ok) return skip(withHint(sessionEnv.reason, candidate));
  const env = sessionEnv.env;
  // On macOS `ps` cuts a value at a word with `=` after a space, so the variables are compared with the start record there.
  if (process.platform === 'darwin') {
    const changed = environmentMismatchOf(sessionEnv, candidate);
    if (changed !== null) return skip(withHint(changed, candidate));
  }
  const omitted = sessionEnv.omitted.filter((name) => !SHELL_SET_NAMES.has(name));
  if (env[TEAM_WORKER_VARIABLE] !== undefined) return skip(TEAM_WORKER);
  const role = teamRoleOf(candidate.cwd, pane, env);
  if (role !== null) return skip(role);
  if (!(await inForeground(candidate.pid))) return skip(NOT_FOREGROUND);
  const route = await routeOf(candidate.pid, checked.value.info.panePid, checked.value.table);
  if ('skip' in route) return route;
  const program = programOf(argv.value, env);
  if (program === null) return skip(withHint(NO_PROGRAM, candidate));
  if (!(await programRuns(program, env))) return skip(withHint(PROGRAM_FAILED, candidate));
  if (!hasTranscript(candidate.sessionId, candidate.cwd, env)) return skip(NO_TRANSCRIPT);
  const field = fieldReason(await readField(socket, pane));
  if (field !== null) return skip(field);
  const flags = claudeFlagsOf(argv.value, process.platform === 'linux');
  if (flags === null) return skip(withHint('the arguments of the session are not known', candidate));
  const configDir = env.CLAUDE_CONFIG_DIR ?? null;
  const manual = manualResumeCommand({ cwd: candidate.cwd, configDir, flags, sessionId: candidate.sessionId });
  return { value: { pane, socket, route: route.value.route, shells: route.value.shells, flags, program, env, manual, omitted } };
}

/**
 * Sends keys to the pane with the check in the same server step: the keys go out only while the pane is alive, out of any
 * mode and not synchronized with other panes. `keys` is the tmux argument list of `send-keys`, e.g. `Enter`.
 */
async function sendGuarded(socket: string, pane: string, keys: string): Promise<void> {
  const guard = `#{==:#{pane_id} #{pane_dead} #{pane_in_mode} #{pane_synchronized},${pane} 0 0 0}`;
  await tmux(socket, ['if-shell', '-F', '-t', pane, guard, `send-keys -t ${pane} ${keys}`]);
}

/** The reason the session cannot take `/exit` now, as the host shows it at this moment; null when it is still the idle interactive session. */
async function hostStateOf(candidate: RestartCandidate, env: NodeJS.ProcessEnv): Promise<string | null> {
  const host = await readHost(env);
  if (host.host !== 'ok') return 'the host did not answer';
  const row = host.rows.find((item) => rowSessionId(item) === candidate.sessionId);
  if (row === undefined || row.pid !== candidate.pid) return 'the session changed before /exit';
  if (row.kind !== 'interactive') return 'not an interactive session';
  if (row.status !== 'idle') return `session is ${typeof row.status === 'string' ? row.status : 'unknown'}`;
  return null;
}

/** Removes the `/exit` typed by OMC: five BSpace, sent only while the pane is still the checked one, then waits until the prompt no longer holds exactly that. */
async function removeExitText(plan: Plan): Promise<void> {
  await sendGuarded(plan.socket, plan.pane, 'BSpace BSpace BSpace BSpace BSpace');
  await fieldWhen(plan.socket, plan.pane, (field) => !inputFieldIsExactly(field, EXIT_TEXT), FIELD_WAIT_MS);
}

/** Removes `/exit` only when the prompt holds exactly that: other text is the user's and stays. */
async function removeOwnExit(plan: Plan): Promise<void> {
  if (inputFieldIsExactly(await readField(plan.socket, plan.pane), EXIT_TEXT)) await removeExitText(plan);
}

/** The part of a reason that says the prompt may still hold `/exit`. */
function exitKeptNote(plan: Plan): string {
  return `; the prompt of pane ${plan.pane} may still hold ${EXIT_TEXT}: delete it before typing`;
}

/** A note for a reason when the prompt may still hold `/exit`; empty when the prompt is empty. */
async function exitLeftNote(plan: Plan): Promise<string> {
  const field = await readField(plan.socket, plan.pane);
  return field.kind === 'empty' ? '' : exitKeptNote(plan);
}

/**
 * Types `/exit` and submits it once the field holds exactly that. Returns the reason to stop, or null when Enter was sent.
 * The caller holds the pane lock. An interrupt stops it before `/exit` is typed, and before Enter: then the text is removed, and
 * the reason says so only when the prompt is empty afterwards.
 */
async function sendExit(candidate: RestartCandidate, plan: Plan, options: RestartOptions): Promise<string | null> {
  const stillIdle = await hostStateOf(candidate, options.env);
  if (stillIdle !== null) return stillIdle;
  if (options.signal?.aborted) return INTERRUPTED;
  await sendGuarded(plan.socket, plan.pane, `-l -- '${EXIT_TEXT}'`);
  const exact = (field: PaneInputField): boolean => inputFieldIsExactly(field, EXIT_TEXT);
  if (!exact(await fieldWhen(plan.socket, plan.pane, exact, FIELD_WAIT_MS))) {
    // Our text is removed only when no other text is in the field: an empty field, or one that holds exactly /exit.
    const now = await readField(plan.socket, plan.pane);
    if (now.kind === 'empty' || exact(now)) await removeExitText(plan);
    return `the prompt changed while typing; check pane ${plan.pane}${await exitLeftNote(plan)}`;
  }
  if (options.signal?.aborted) {
    await removeOwnExit(plan);
    const note = await exitLeftNote(plan);
    return note === ''
      ? `${INTERRUPTED_BEFORE_ENTER}; the /exit typed into the pane was removed; left as it is`
      : `${INTERRUPTED_BEFORE_ENTER}; left as it is${note}`;
  }
  await sendGuarded(plan.socket, plan.pane, 'Enter');
  return null;
}

async function waitForEnd(pid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (isProcessAlive(pid)) {
    if (Date.now() >= deadline) return false;
    await delay(POLL_MS);
  }
  return true;
}

/** Puts the pane's remain-on-exit back. A respawned pane that is dead keeps the option on so it stays visible; returns whether the option is back. */
async function restoreOption(plan: Plan, previous: string | null): Promise<boolean> {
  if (plan.route !== 'respawn') return true;
  const info = await readPane(plan.socket, plan.pane);
  if (info === null || info.dead) return false;
  try {
    await setRemainOnExit(plan.socket, plan.pane, previous);
    return true;
  } catch {
    return false;
  }
}

/** The pane's own remain-on-exit; null when the pane does not set it, so it takes the default. */
async function remainOnExitOf(socket: string, pane: string): Promise<string | null> {
  const value = (await tmux(socket, ['show-options', '-p', '-q', '-v', '-t', pane, 'remain-on-exit'])).trim();
  return value === '' ? null : value;
}

/** Sets the pane's own remain-on-exit, or unsets it so that the pane takes the default again. */
async function setRemainOnExit(socket: string, pane: string, value: string | null): Promise<void> {
  if (value === null) {
    await tmux(socket, ['set-option', '-p', '-u', '-t', pane, 'remain-on-exit']);
  } else {
    await tmux(socket, ['set-option', '-p', '-t', pane, 'remain-on-exit', value]);
  }
}

/** A session that does not exit: a background task gets one Escape, and an exit typed into the field is removed. */
async function leaveRunning(candidate: RestartCandidate, plan: Plan, previous: string | null, timing: RestartTiming): Promise<RestartResult> {
  const { pane, socket } = plan;
  let screen = '';
  try {
    screen = await tmux(socket, ['capture-pane', '-p', '-t', pane]);
  } catch {
    screen = '';
  }
  if (!screen.includes(BACKGROUND_WORK)) {
    await removeOwnExit(plan);
    const reason = `did not exit within ${Math.round(timing.exitWaitMs / 1000)} s; left as it is${await exitLeftNote(plan)}`;
    return resultOf(candidate, pane, 'left', afterExit(reason, plan, 'running'));
  }
  await sendGuarded(socket, pane, 'Escape');
  await delay(POLL_MS);
  await removeOwnExit(plan);
  const field = await readField(socket, pane);
  if (field.kind === 'empty') {
    const restored = await restoreOption(plan, previous);
    const reason = 'background work is running; restart cancelled, session left as it is';
    return resultOf(candidate, pane, 'skipped', restored ? reason : `${reason}; remain-on-exit stays on, remove it with: ${unsetCommand(plan)}`);
  }
  const exitKept = inputFieldIsExactly(field, EXIT_TEXT) ? exitKeptNote(plan) : '';
  return resultOf(candidate, pane, 'left', afterExit(`an exit dialog is open in pane ${pane}${exitKept}`, plan, 'running'));
}

/** Whether a shell of the route holds the terminal's foreground: Claude has ended and that shell is back at its prompt. */
async function shellAtPrompt(shells: number[]): Promise<boolean> {
  for (const pid of shells) {
    if (await inForeground(pid)) return true;
  }
  return false;
}

/** Whether the pane is ready for the restart command: a dead pane when Claude is the pane's last command, else a shell of the route at its prompt in two reads. */
async function paneReady(plan: Plan, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  let streak = 0;
  while (Date.now() < deadline) {
    const info = await readPane(plan.socket, plan.pane);
    let ready = false;
    if (info !== null && plan.route === 'respawn') {
      ready = info.dead;
    } else if (info !== null && !info.dead && !info.inMode) {
      ready = await shellAtPrompt(plan.shells);
    }
    streak = ready ? streak + 1 : 0;
    if (plan.route === 'respawn' ? ready : streak >= 2) return true;
    await delay(POLL_MS);
  }
  return false;
}

/** Starts the restart command in the dead pane. Returns the reason it did not start, or null. */
async function respawnWith(plan: Plan, candidate: RestartCandidate, launcher: RestartLauncher): Promise<string | null> {
  try {
    await tmux(plan.socket, ['respawn-pane', '-t', plan.pane, '-c', candidate.cwd, ...launcher.argv]);
    return null;
  } catch {
    return 'the pane cannot be respawned';
  }
}

/** Types the start file's command into the shell and submits it. Returns the reason it did not start, or null. */
async function typeLauncher(plan: Plan, launcher: RestartLauncher): Promise<string | null> {
  try {
    // Ends a line the user left unfinished in the shell, so that the restart command does not join it and run with it.
    await sendGuarded(plan.socket, plan.pane, 'C-c');
    await sendGuarded(plan.socket, plan.pane, `-l -- '${launcher.argv.join(' ')}'`);
    await sendGuarded(plan.socket, plan.pane, 'Enter');
    return null;
  } catch {
    return 'the restart command cannot be typed into the pane';
  }
}

/** Whether the host shows the session again, with a live pid that is in the process tree of its pane, in two reads in a row. */
async function restartedInPane(candidate: RestartCandidate, plan: Plan, env: NodeJS.ProcessEnv): Promise<boolean> {
  const read = await readHost(env);
  if (read.host !== 'ok') return false;
  const info = await readPane(plan.socket, plan.pane);
  if (info === null || info.dead) return false;
  const table = await readProcessTable();
  if (table === null) return false;
  const tree = assignTrees(table, [{ key: 'pane', pid: info.panePid }]).get('pane') ?? [];
  return read.rows.some((row) => (
    rowSessionId(row) === candidate.sessionId
    && typeof row.pid === 'number'
    && row.pid !== candidate.pid
    && tree.includes(row.pid)
    && isProcessAlive(row.pid)
  ));
}

async function confirmedRestart(candidate: RestartCandidate, plan: Plan, env: NodeJS.ProcessEnv, timing: RestartTiming): Promise<boolean> {
  const deadline = Date.now() + timing.confirmWaitMs;
  let streak = 0;
  while (Date.now() < deadline) {
    streak = (await restartedInPane(candidate, plan, env)) ? streak + 1 : 0;
    if (streak >= 2) return true;
    await delay(CONFIRM_POLL_MS);
  }
  return false;
}

function removeLauncher(launcher: RestartLauncher): void {
  try {
    launcher.remove();
  } catch {
    // Already removed by the start file itself.
  }
}

/**
 * S3 to S9 under the pane lock, which is held from the re-read of the plan until the restarted session is confirmed and the
 * option is back.
 */
async function restartLocked(candidate: RestartCandidate, pane: string, socket: string, options: RestartOptions, timing: RestartTiming): Promise<RestartResult> {
  if (options.signal?.aborted) return resultOf(candidate, pane, 'skipped', INTERRUPTED);
  // The plan is read again under the lock: nothing typed into the pane depends on a check made before it.
  const planned = await planOf(candidate, options);
  if ('skip' in planned) return resultOf(candidate, pane, 'skipped', planned.skip);
  const plan = planned.value;
  let launcher: RestartLauncher;
  try {
    launcher = writeRestartLauncher({
      env: plan.env,
      cwd: candidate.cwd,
      program: plan.program,
      args: [...plan.flags, '--resume', candidate.sessionId],
    });
  } catch {
    return resultOf(candidate, pane, 'skipped', 'the restart file cannot be written');
  }
  if (plan.route === 'shell' && !SAFE_TYPED.test(launcher.path)) {
    removeLauncher(launcher);
    return resultOf(candidate, pane, 'skipped', 'the restart file path cannot be typed into the pane');
  }
  let previous: string | null = null;
  let typing = false;
  let started = false;
  try {
    if (plan.route === 'respawn') {
      try {
        previous = await remainOnExitOf(socket, pane);
        await setRemainOnExit(socket, pane, 'on');
      } catch {
        return resultOf(candidate, pane, 'skipped', 'remain-on-exit cannot be set');
      }
    }
    process.stderr.write(`omc: restarting ${candidate.sessionId} in pane ${pane}; if it does not come back there and no session of it runs, resume it with: ${plan.manual}\n`);
    const note = omittedNote(plan.omitted);
    if (note !== '') process.stderr.write(`omc: ${candidate.sessionId}: ${note}\n`);
    typing = true;
    const stop = await sendExit(candidate, plan, options);
    if (stop !== null) {
      await restoreOption(plan, previous);
      return resultOf(candidate, pane, 'skipped', stop);
    }
    if (!(await waitForEnd(candidate.pid, timing.exitWaitMs))) {
      return await leaveRunning(candidate, plan, previous, timing);
    }
    if (!(await paneReady(plan, timing.shellWaitMs))) {
      const reason = plan.route === 'respawn' ? 'the pane did not close after the session ended' : 'the shell of the pane did not come back to its prompt';
      return resultOf(candidate, pane, 'not-restarted', afterExit(reason, plan, 'ended'));
    }
    const failure = plan.route === 'respawn'
      ? await respawnWith(plan, candidate, launcher)
      : await typeLauncher(plan, launcher);
    if (failure !== null) return resultOf(candidate, pane, 'not-restarted', afterExit(failure, plan, 'ended'));
    started = true;
    if (!(await confirmedRestart(candidate, plan, options.env, timing))) {
      return resultOf(candidate, pane, 'not-restarted', afterExit(`restart not confirmed in pane ${pane}`, plan, 'started'));
    }
    const restored = await restoreOption(plan, previous);
    const notes = [omittedNote(plan.omitted), restored ? '' : `remain-on-exit stays on, remove it with: ${unsetCommand(plan)}`];
    return resultOf(candidate, pane, 'restarted', notes.filter((part) => part !== '').join('; '));
  } catch (error) {
    // The option stays on while the old process still runs: the pane must not close with it.
    if (!typing || !isProcessAlive(candidate.pid)) await restoreOption(plan, previous);
    const message = error instanceof Error ? error.message : String(error);
    const stage: Stage = started ? 'started' : isProcessAlive(candidate.pid) ? 'running' : 'ended';
    return resultOf(candidate, pane, 'not-restarted', afterExit(`restart failed: ${message}`, plan, stage));
  } finally {
    // The start file holds the environment: it is removed whatever the result. A start that ran has already removed it itself.
    removeLauncher(launcher);
  }
}

async function exitAndResume(candidate: RestartCandidate, pane: string, socket: string, options: RestartOptions, timing: RestartTiming): Promise<RestartResult> {
  const outcome = await withPaneInputLock(socket, pane, LOCK_WAIT_MS, () => restartLocked(candidate, pane, socket, options, timing));
  return outcome === PANE_INPUT_BUSY ? resultOf(candidate, pane, 'skipped', 'another OMC process is typing in this pane') : outcome;
}

async function restartOne(candidate: RestartCandidate, options: RestartOptions, timing: RestartTiming): Promise<RestartResult> {
  if (candidate.sessionId === options.env.CLAUDE_CODE_SESSION_ID) {
    return resultOf(candidate, candidate.tmuxPane, 'skipped', 'this is the session that runs the command');
  }
  if (options.signal?.aborted) return resultOf(candidate, candidate.tmuxPane, 'skipped', INTERRUPTED);
  const planned = await planOf(candidate, options);
  if ('skip' in planned) return resultOf(candidate, candidate.tmuxPane, 'skipped', planned.skip);
  if (options.dryRun) return resultOf(candidate, planned.value.pane, 'would-restart', omittedNote(planned.value.omitted));
  return exitAndResume(candidate, planned.value.pane, planned.value.socket, options, timing);
}

/**
 * Restarts the candidates, at most MAX_PARALLEL at a time, and returns one result per candidate in order. Sends no key when
 * dryRun is set. A session that has not sent `/exit` when the signal is aborted is not started.
 */
export async function restartStaleSessions(candidates: RestartCandidate[], options: RestartOptions): Promise<RestartResult[]> {
  const timing: RestartTiming = { ...DEFAULT_TIMING, ...options.timing };
  const results: RestartResult[] = [];
  for (let start = 0; start < candidates.length; start += MAX_PARALLEL) {
    const chunk = candidates.slice(start, start + MAX_PARALLEL);
    results.push(...(await Promise.all(chunk.map((candidate) => restartOne(candidate, options, timing)))));
  }
  return results;
}
