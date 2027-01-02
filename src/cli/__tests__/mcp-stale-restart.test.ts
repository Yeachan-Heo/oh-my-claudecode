import { execFileSync, spawn, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMcpStale } from '../commands/mcp-stale.js';
import {
  claudeFlagsOf,
  environmentMismatchOf,
  restartStaleSessions,
  type RestartCandidate,
  type RestartResult,
  type RestartTiming,
} from '../mcp-stale-restart.js';
import { parseDarwinProcessEnvironment } from '../mcp-restart-launcher.js';
import { withPaneInputLock } from '../../team/pane-input-lock.js';
import { teamOmcRoot } from '../../team/state-paths.js';
import { encodeProjectPath } from '../../utils/encode-project-path.js';

const SESSION = '5f2a8c1e-0000-4000-8000-00000000c0de';
const SECOND = '7b1d9e2f-0000-4000-8000-00000000d1e2';
const SECRET = 'sk-test-secret-value';
const AFTER_END = 'after that session ends, resume it with: ';
const CHECK_PANE = 'only if Claude is not running there: ';
/** Short waits for the cases that wait for a timeout. */
const QUICK: Partial<RestartTiming> = { exitWaitMs: 3_000, shellWaitMs: 3_000, confirmWaitMs: 5_000 };
/** Waits for a restart that is meant to succeed: the confirmation keeps its default, the exit and the shell get room on a slow machine. */
const SUCCESS_WAITS: Partial<RestartTiming> = { exitWaitMs: 10_000, shellWaitMs: 10_000 };

/** Whether the tmux binary runs here: the restart tests drive a real tmux server. */
function tmuxRuns(): boolean {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore', windowsHide: true, timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

const REAL_TMUX = process.platform !== 'win32' && tmuxRuns();

// A stand-in for the claude CLI. It runs under the node that `bin/node` links to, so that tmux reads a provider and not a shell in the pane. `agents` prints
// the live rows of FAKE_CLAUDE_STATE/rows, one file per running fake. `--version` prints a version. Any other call writes its
// row, draws the input field, appends every byte it reads to `keys`, and ends on /exit. FAKE_RECORD_ENV names the variables
// written to `env.json` at start. FAKE_BACKGROUND leaves background work running on /exit; FAKE_IGNORE_EXIT ignores /exit;
// FAKE_EXIT_DELAY_MS ends after a delay and holds its input until then; FAKE_APPEND_ON_EXIT adds text after /exit; FAKE_FAIL_RESUME exits at once on --resume;
// FAKE_VANISH_ROW makes the row of a resumed process disappear on its first read. FAKE_SWALLOW_ENTER ignores Enter; FAKE_DIALOG
// opens a dialog with text in its field on /exit, and background work stays running. FAKE_STUCK_EXIT keeps /exit in the field
// with background work running, and ignores Backspace. Every start, exit and uncaught error is appended to stand-in.log in the state folder.
const FAKE_CLAUDE = `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const state = process.env.FAKE_CLAUDE_STATE;
function log(line) {
  fs.appendFileSync(path.join(state, 'stand-in.log'), line + '\\n');
}
process.on('uncaughtException', (error) => {
  log('uncaught ' + error.stack);
  process.exit(1);
});
process.on('exit', (code) => log('exit ' + code));
log('start ' + process.argv.slice(2).join(' '));
const rows = path.join(state, 'rows');
fs.mkdirSync(rows, { recursive: true });
if (process.argv[2] === '--version') {
  process.stdout.write('1.0.0 (fake)\\n');
  process.exit(0);
}
if (process.argv[2] === 'agents') {
  const live = [];
  for (const name of fs.readdirSync(rows)) {
    const file = path.join(rows, name);
    let row;
    try {
      row = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    if (row.vanish) fs.unlinkSync(file);
    try {
      process.kill(row.pid, 0);
      live.push(row);
    } catch {
      // Not alive.
    }
  }
  process.stdout.write(JSON.stringify(live));
  process.exit(0);
}
const resumed = process.argv.includes('--resume');
if (resumed && process.env.FAKE_FAIL_RESUME) process.exit(1);
const flag = ['--session-id', '--resume'].map((name) => process.argv.indexOf(name)).find((index) => index >= 0);
const sessionId = flag === undefined ? '' : process.argv[flag + 1];
const rowFile = path.join(rows, process.pid + '.json');
const writeRow = (status) => fs.writeFileSync(rowFile, JSON.stringify({
  sessionId, pid: process.pid, cwd: process.cwd(), kind: 'interactive', status, vanish: resumed && Boolean(process.env.FAKE_VANISH_ROW),
}));
process.on('exit', () => {
  try {
    fs.unlinkSync(rowFile);
  } catch {
    // Already gone.
  }
});
if (process.env.FAKE_RECORD_ENV) {
  const env = {};
  for (const name of process.env.FAKE_RECORD_ENV.split(',')) env[name] = process.env[name] ?? null;
  fs.writeFileSync(path.join(state, 'env.json'), JSON.stringify({ cwd: process.cwd(), env }));
}
writeRow('idle');
fs.writeFileSync(path.join(state, 'args'), process.argv.slice(2).join(' ') + '\\n');
let buffer = '';
let background = false;
let timer = null;
const redrawDelay = Number(process.env.FAKE_REDRAW_DELAY_MS || 0);
function draw() {
  const rule = '─'.repeat(40);
  const lines = ['\\x1b[2J\\x1b[H'];
  if (background) lines.push('Background work is running');
  lines.push(rule, (process.env.FAKE_PROMPT || '❯') + ' ' + buffer, rule);
  process.stdout.write(lines.join('\\r\\n'));
}
function schedule() {
  if (redrawDelay > 0) {
    clearTimeout(timer);
    timer = setTimeout(draw, redrawDelay);
  } else {
    draw();
  }
}
function submit() {
  const line = buffer;
  buffer = '';
  if (line !== '/exit' || process.env.FAKE_IGNORE_EXIT) return;
  if (process.env.FAKE_DIALOG) {
    background = true;
    buffer = 'dialog text';
    return;
  }
  if (process.env.FAKE_STUCK_EXIT) {
    background = true;
    buffer = line;
    return;
  }
  if (process.env.FAKE_BACKGROUND) {
    background = true;
    return;
  }
  const exitDelay = Number(process.env.FAKE_EXIT_DELAY_MS || 0);
  if (exitDelay > 0) {
    // The input is held until the exit: text typed meanwhile waits in the terminal for the shell.
    process.stdin.pause();
    setTimeout(() => process.exit(0), exitDelay);
  } else {
    process.exit(0);
  }
}
process.stdin.on('data', (chunk) => {
  fs.appendFileSync(path.join(state, 'keys'), chunk);
  for (const ch of chunk.toString('utf8')) {
    if (ch === '\\r' || ch === '\\n') {
      if (!process.env.FAKE_SWALLOW_ENTER) submit();
    } else if (ch === '\\x7f' || ch === '\\b') {
      if (!process.env.FAKE_STUCK_EXIT) buffer = buffer.slice(0, -1);
    } else if (ch !== '\\x1b') buffer += ch;
  }
  if (process.env.FAKE_APPEND_ON_EXIT && buffer === '/exit') buffer += ' x';
  schedule();
});
process.stdin.on('end', () => process.exit(0));
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
draw();
`;

// The login shell of the panes: it runs the command with the PATH of the test, without a login profile. It is bash: bash replaces
// itself with a single command it runs, so a pane's process is the command itself. dash, the /bin/sh of Debian and Ubuntu, keeps
// a `sh -c` process that waits for the command, which, above an interactive shell, makes the restart skip the pane.
const FAKE_SHELL = '#!/bin/sh\nexec /bin/bash -c "$2"\n';

/** Variables a developer's shell may carry into the test: they would change what the fake session sees. */
const AMBIENT_PREFIXES = ['ANTHROPIC_', 'AWS_', 'CLAUDE_', 'GOOGLE_', 'OMC_'];
/** Names a POSIX shell can export. A developer's environment may carry others, such as the names npm sets with dashes. */
const SHELL_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

let root: string;
let home: string;
let bin: string;
let state: string;
let cwd: string;
let socket: string;
let pane: string;
/** The variable names of the pane's process at its start, as the start record would hold them. */
let paneNames: string[] = [];
let tmpDir: string;
let stopAll: AbortController;
let savedHome: string | undefined;
let savedUserProfile: string | undefined;
let savedTmpdir: string | undefined;

function testEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  for (const name of Object.keys(env)) {
    // UID and EUID are readonly in bash: a developer's shell that exports them would change the names the restart reports.
    const ambient = AMBIENT_PREFIXES.some((prefix) => name.startsWith(prefix));
    if (ambient || !SHELL_NAME.test(name) || name === 'UID' || name === 'EUID') delete env[name];
  }
  Object.assign(env, {
    ...extra,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
    HOME: home,
    USERPROFILE: home,
    SHELL: join(bin, 'fake-shell'),
    FAKE_CLAUDE_STATE: state,
  });
  delete env.TMUX;
  // bash reads BASH_ENV when it runs the pane's -c script: a value from the developer's shell would change what the pane runs.
  delete env.BASH_ENV;
  delete env.CLAUDE_CODE_SESSION_ID;
  return env;
}

function tmux(args: string[], env: NodeJS.ProcessEnv = testEnv()): string {
  return execFileSync('tmux', ['-u', '-S', socket, ...args], { encoding: 'utf8', env, windowsHide: true }).trim();
}

/**
 * Starts the pane's first command on the private server of the test; the server takes `extra` as its environment. The server
 * reads no configuration file, so the test does not depend on the developer's tmux.conf.
 */
function startPane(command: string, extra: Record<string, string> = {}): void {
  const env = testEnv(extra);
  // tmux adds these to the environment of the pane's process.
  paneNames = [...Object.keys(env), 'TERM', 'TMUX', 'TMUX_PANE', 'TERM_PROGRAM', 'TERM_PROGRAM_VERSION', 'COLORTERM'];
  pane = tmux(['-f', '/dev/null', 'new-session', '-d', '-s', 'work', '-c', cwd, '-P', '-F', '#{pane_id}', command], env);
}

/** Types a line into the pane's program, then submits it. */
function typeLine(text: string, paneId = pane): void {
  tmux(['send-keys', '-t', paneId, '-l', '--', text]);
  tmux(['send-keys', '-t', paneId, 'Enter']);
}

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition: () => boolean, ms: number): Promise<void> {
  for (let waited = 0; waited < ms; waited += 50) {
    if (condition()) return;
    await delay(50);
  }
  throw new Error('condition not met in time');
}

function rowsDir(): string {
  return join(state, 'rows');
}

/** The row the fake wrote for a session, or null while it has not written one. */
function rowFileOf(sessionId: string): string | null {
  if (!existsSync(rowsDir())) return null;
  for (const name of readdirSync(rowsDir())) {
    try {
      const row = JSON.parse(readFileSync(join(rowsDir(), name), 'utf8')) as { sessionId?: unknown };
      if (row.sessionId === sessionId) return join(rowsDir(), name);
    } catch {
      // Still being written.
    }
  }
  return null;
}

/** The pane's screen now, or the reason it cannot be read: the tmux server may already be gone. */
function paneScreen(paneId: string): string {
  try {
    return capture(paneId);
  } catch (error) {
    return `(pane not captured: ${error instanceof Error ? error.message : String(error)})`;
  }
}

/** The stderr of a run, or a placeholder: a command that never started has no stderr at all, only an error. */
function stderrText(result: SpawnSyncReturns<string>): string {
  return result.stderr?.trim() || '(empty)';
}

/**
 * What the stand-in left behind: its own log, the PATH lookup of claude, and a direct run of its --version. The log is read
 * before the run, so the run's own lines do not hide the start that failed.
 */
function standInReport(): string {
  const logFile = join(state, 'stand-in.log');
  const log = existsSync(logFile) ? readFileSync(logFile, 'utf8').trim() : '(none: the stand-in never started)';
  const lookup = spawnSync('sh', ['-c', 'command -v claude'], { encoding: 'utf8', env: testEnv(), windowsHide: true });
  const run = spawnSync(join(bin, 'claude'), ['--version'], { encoding: 'utf8', env: testEnv(), timeout: 10_000, windowsHide: true });
  const runOutcome = run.error
    ? `could not start: ${run.error.message}`
    : `exit ${run.status ?? `signal ${run.signal}`}, stderr:\n${stderrText(run)}`;
  return [
    `stand-in log:\n${log}`,
    `PATH lookup: ${lookup.status === 0 ? lookup.stdout.trim() : `exit ${lookup.status}, stderr: ${stderrText(lookup)}`}`,
    `stand-in --version: ${runOutcome}`,
  ].join('\n');
}

/**
 * The pid of the session's claude once its row is written and its field is drawn in the pane. On a timeout the error carries
 * the last pane screen and the stand-in report, so a failing run shows why claude never became ready.
 */
async function claudeReady(sessionId: string, paneId: string): Promise<number> {
  let screen = '(pane not captured)';
  for (let waited = 0; waited < 15_000; waited += 100) {
    screen = paneScreen(paneId);
    const file = rowFileOf(sessionId);
    if (file !== null && screen.includes('─')) {
      const row = JSON.parse(readFileSync(file, 'utf8')) as { pid: number };
      return row.pid;
    }
    await delay(100);
  }
  throw new Error(`no claude for ${sessionId}\npane:\n${screen.trimEnd()}\n${standInReport()}`);
}

function setRowStatus(sessionId: string, status: string): void {
  const file = rowFileOf(sessionId);
  if (file === null) throw new Error(`no row for ${sessionId}`);
  const row = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  writeFileSync(file, JSON.stringify({ ...row, status }));
}

/** Every byte the fake claude read from its terminal, in order. */
function keysTyped(): string {
  return existsSync(join(state, 'keys')) ? readFileSync(join(state, 'keys'), 'utf8') : '';
}

/** The variables and directory the latest fake claude started with. */
function startEnvRecord(): { cwd: string; env: Record<string, string | null> } {
  return JSON.parse(readFileSync(join(state, 'env.json'), 'utf8')) as { cwd: string; env: Record<string, string | null> };
}

function remainOnExit(paneId = pane): string {
  return tmux(['show-options', '-p', '-q', '-v', '-t', paneId, 'remain-on-exit']);
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function capture(paneId = pane): string {
  return tmux(['capture-pane', '-p', '-t', paneId]);
}

/** A transcript with one message, in the project folder of the test directory, as Claude writes it. */
function writeTranscript(sessionId = SESSION, configRoot = join(home, '.claude')): void {
  const dir = join(configRoot, 'projects', encodeProjectPath(cwd));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${sessionId}.jsonl`), `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } })}\n`);
}

function candidateFor(pid: number, overrides: Partial<RestartCandidate> = {}): RestartCandidate {
  return {
    sessionId: SESSION,
    pid,
    cwd,
    status: 'idle',
    kind: 'interactive',
    restartable: true,
    pluginsOnly: false,
    tmuxPane: pane,
    tmuxSocket: socket,
    // The start record of the session: the default config directory, and the variables of the pane's process.
    configDir: join(home, '.claude'),
    envNames: paneNames,
    ...overrides,
  };
}

/** Restarts with the test's stop signal unless the test passes its own: afterEach stops what is still running. */
function restart(
  candidates: RestartCandidate[],
  options: { dryRun?: boolean; timing?: Partial<RestartTiming>; env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {},
): Promise<RestartResult[]> {
  return restartStaleSessions(candidates, {
    dryRun: options.dryRun ?? false,
    env: options.env ?? testEnv(),
    timing: options.timing,
    signal: options.signal ?? stopAll.signal,
  });
}

/** The launcher folders a restart left in a temporary folder: a failed restart must leave none. */
function launcherLeftovers(dir = tmpDir): string[] {
  return readdirSync(dir).filter((name) => name.startsWith('omc-restart-'));
}

/** A word of a POSIX shell that prints `text` unchanged. */
function shellWord(text: string): string {
  return `'${text.replace(/'/g, `'"'"'`)}'`;
}

/**
 * Runs `run` with a tmux first on the PATH that fails every client call whose words contain `fragment`; with `silent` the call
 * does nothing and succeeds instead. The server is the real one. PATH is restored when `run` ends.
 */
async function withTmuxFault<T>(fragment: string, silent: boolean, run: () => Promise<T>): Promise<T> {
  const real = execFileSync('sh', ['-c', 'command -v tmux'], { encoding: 'utf8', windowsHide: true }).trim();
  const faultBin = join(root, 'tmux-fault');
  mkdirSync(faultBin, { recursive: true });
  const onFault = silent ? 'exit 0' : "echo 'tmux: fault injected by the test' >&2; exit 1";
  writeFileSync(join(faultBin, 'tmux'), [
    '#!/bin/sh',
    `fault=${shellWord(fragment)}`,
    'case " $* " in',
    '  *"$fault"*) ' + onFault + ';;',
    'esac',
    `exec ${shellWord(real)} "$@"`,
    '',
  ].join('\n'));
  chmodSync(join(faultBin, 'tmux'), 0o755);
  const savedPath = process.env.PATH;
  process.env.PATH = `${faultBin}${delimiter}${savedPath ?? ''}`;
  try {
    return await run();
  } finally {
    restoreEnv('PATH', savedPath);
  }
}

function writeTeam(name: string, config: Record<string, unknown>): void {
  const dir = join(teamOmcRoot(cwd), 'state', 'team', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'config.json'), JSON.stringify(config));
}

function gitIn(dir: string, args: string[]): void {
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd: dir,
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'OMC Test',
      GIT_AUTHOR_EMAIL: 'omc-test@example.invalid',
      GIT_COMMITTER_NAME: 'OMC Test',
      GIT_COMMITTER_EMAIL: 'omc-test@example.invalid',
    },
  });
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

/** The names a restart lists as not carried over, from a reason or from a stderr line, sorted. */
function notCarriedNames(text: string): string[] {
  const match = /not carried over to the new session: ([^\n]*)/.exec(text);
  return match === null ? [] : match[1].split(', ').sort();
}

describe('claudeFlagsOf', () => {
  it('keeps the flags that shape the session and drops the conversation and the start task', () => {
    const argv = ['claude', '--session-id', SESSION, '--model', 'opus', '--dangerously-skip-permissions', 'fix the tests'];
    expect(claudeFlagsOf(argv, true)).toEqual(['--model', 'opus', '--dangerously-skip-permissions']);
  });

  it('reads the flags after the script of a node runner', () => {
    expect(claudeFlagsOf(['node', '/usr/lib/claude/cli.js', '--model', 'opus', '--resume', SESSION], true)).toEqual(['--model', 'opus']);
  });

  it('refuses a flag it does not know, and a start task that an ambiguous split may have broken', () => {
    expect(claudeFlagsOf(['claude', '--unknown-flag'], true)).toBeNull();
    // `ps` on macOS splits a value with a space into two words, and the second one is a start task that cannot be told apart.
    expect(claudeFlagsOf(['claude', '--agent', 'my', 'agent'], false)).toBeNull();
  });

  it('refuses a session with a flag that takes several values, since their end cannot be told from the start task', () => {
    expect(claudeFlagsOf(['claude', '--add-dir', '/srv/a', '/srv/b', '--model', 'opus'], true)).toBeNull();
    expect(claudeFlagsOf(['claude', '--mcp-config=servers.json', '--model', 'opus'], true)).toBeNull();
  });
});

describe('environmentMismatchOf', () => {
  const homeDir = '/home/ana';
  const start = { configDir: join(homeDir, '.claude'), envNames: ['HOME', 'PATH', 'TMUX_PANE'] };
  const withConfigDir = { ...start, envNames: [...start.envNames, 'CLAUDE_CONFIG_DIR'] };
  /** The environment of a session in the pane; `omitted` holds the names the launcher does not carry over. */
  function sessionWith(env: Record<string, string>, omitted: string[] = []): { env: Record<string, string>; omitted: string[] } {
    return { env: { HOME: homeDir, PATH: '/usr/bin', TMUX_PANE: '%1', ...env }, omitted };
  }

  it('accepts a session whose variables and config directory are the ones its start recorded', () => {
    expect(environmentMismatchOf(sessionWith({}), start)).toBeNull();
  });

  it('refuses a start record with no variable names, as a record from before they were kept has', () => {
    expect(environmentMismatchOf(sessionWith({}), { ...start, envNames: null })).toBe(
      'its start record has no config directory or variable names, so its environment cannot be checked',
    );
  });

  it('refuses a start record with no config directory', () => {
    expect(environmentMismatchOf(sessionWith({}), { ...start, configDir: null })).toBe(
      'its start record has no config directory or variable names, so its environment cannot be checked',
    );
  });

  it('refuses a variable the start did not record, and does not name it', () => {
    const reason = environmentMismatchOf(sessionWith({ StrictHostKeyChecking: 'no' }), start);

    expect(reason).toBe('the session has a variable that its start did not record');
    expect(reason).not.toContain('StrictHostKeyChecking');
  });

  it('refuses a variable that was set after the start', () => {
    expect(environmentMismatchOf(sessionWith({ CLAUDE_TEST_LATE: 'value' }), start)).toBe(
      'the session has a variable that its start did not record',
    );
  });

  it('refuses a value with = after a space, which the parser reads as a variable the start did not record', () => {
    const command = `/opt/claude/bin/claude --resume ${SESSION}`;
    const parsed = parseDarwinProcessEnvironment(`${command}\n`, `${command} HOME=${homeDir} PATH=/usr/bin TMUX_PANE=%1 LESS=-R abc==x\n`, '%1');
    if (!parsed.ok) throw new Error(parsed.reason);

    expect(parsed.env.abc).toBe('=x');
    expect(environmentMismatchOf(parsed, { ...start, envNames: [...start.envNames, 'LESS'] })).toBe(
      'the session has a variable that its start did not record',
    );
  });

  it('refuses a name the launcher does not carry over, when the start did not record it', () => {
    expect(environmentMismatchOf(sessionWith({}, ['OMC.DOTTED']), start)).toBe(
      'the session has a variable that its start did not record',
    );
  });

  it('refuses a config directory other than the recorded one, and names no path', () => {
    const reason = environmentMismatchOf(sessionWith({ CLAUDE_CONFIG_DIR: '/inny' }), withConfigDir);

    expect(reason).toBe('the config directory of the session differs from the one at its start');
    expect(reason).not.toContain('/inny');
  });

  it('accepts the recorded config directory written with a trailing separator', () => {
    expect(environmentMismatchOf(sessionWith({ CLAUDE_CONFIG_DIR: `${join(homeDir, '.claude')}/` }), withConfigDir)).toBeNull();
  });

  it('reads a ~ in the config directory against HOME, as getClaudeConfigDir does', () => {
    const recorded = { configDir: join(homeDir, 'work'), envNames: withConfigDir.envNames };

    expect(environmentMismatchOf(sessionWith({ CLAUDE_CONFIG_DIR: '~/work' }), recorded)).toBeNull();
  });

  it('does not compare the names the shell sets or removes itself', () => {
    const env = { _: '/usr/bin/claude', PWD: homeDir, OLDPWD: '/tmp', SHLVL: '2' };

    expect(environmentMismatchOf(sessionWith(env, ['PPID', 'BASHOPTS']), start)).toBeNull();
  });

  it('does not compare the OpenTelemetry variables or the OAuth token, which Claude Code does not pass to hooks', () => {
    const env = { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318', CLAUDE_CODE_OAUTH_TOKEN: 'oauth-fixture' };

    expect(environmentMismatchOf(sessionWith(env), start)).toBeNull();
  });

  it('still refuses another variable next to them, as a name that only starts like OTEL_ is not one', () => {
    const env = { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318', OTELX_VALUE: 'x' };

    expect(environmentMismatchOf(sessionWith(env), start)).toBe('the session has a variable that its start did not record');
  });

  it('gives a session with CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1 its own reason, and names no variable', () => {
    const reason = environmentMismatchOf(sessionWith({ CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1', StrictHostKeyChecking: 'no' }), start);

    expect(reason).toBe(
      'the session scrubs the environment of its hooks, so its start record cannot be checked against its variables',
    );
    expect(reason).not.toContain('StrictHostKeyChecking');
    expect(reason).not.toContain('CLAUDE_CODE_SUBPROCESS_ENV_SCRUB');
  });

  it('reads the scrub switch only when it is 1', () => {
    expect(environmentMismatchOf(sessionWith({ CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '0' }), start)).toBe(
      'the session has a variable that its start did not record',
    );
  });
});

describe('omc mcp stale --dry-run', () => {
  it('refuses --dry-run without --restart, with exit code 2, and reads nothing', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await runMcpStale({ dryRun: true })).toBe(2);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('--dry-run needs --restart'));
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe.skipIf(!REAL_TMUX)('omc mcp stale --restart', () => {
  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-mcp-restart-')));
    home = join(root, 'home');
    bin = join(root, 'bin');
    state = join(root, 'state');
    cwd = join(root, 'project');
    socket = join(root, 'tmux.sock');
    tmpDir = join(root, 'tmp');
    for (const dir of [home, bin, state, cwd, tmpDir]) mkdirSync(dir, { recursive: true });
    // The stand-in runs under node through `bin/node`, so the path of the node binary, which may hold a space, is not in its first line.
    symlinkSync(process.execPath, join(bin, 'node'));
    writeFileSync(join(bin, 'claude'), FAKE_CLAUDE);
    chmodSync(join(bin, 'claude'), 0o755);
    writeFileSync(join(bin, 'fake-shell'), FAKE_SHELL);
    chmodSync(join(bin, 'fake-shell'), 0o755);
    // A git repository holds the state of the team tests: state outside one goes to the shared HOME/.omc of the run.
    execFileSync('git', ['init', '-q', cwd], { windowsHide: true });
    writeTranscript();
    savedHome = process.env.HOME;
    savedUserProfile = process.env.USERPROFILE;
    savedTmpdir = process.env.TMPDIR;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.TMPDIR = tmpDir;
    stopAll = new AbortController();
  });

  afterEach(() => {
    // A restart that a test left running stops before its next session, then the server of the test goes.
    stopAll.abort();
    try {
      tmux(['kill-server']);
    } catch {
      // No server was started by this test.
    }
    restoreEnv('HOME', savedHome);
    restoreEnv('USERPROFILE', savedUserProfile);
    restoreEnv('TMPDIR', savedTmpdir);
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  it('reports a stand-in that cannot start, and does not fail while reporting it', () => {
    rmSync(join(bin, 'claude'));
    // The report is read directly: it must name the failed start of the missing stand-in.
    expect(standInReport()).toMatch(/stand-in --version: could not start: spawnSync \S+ ENOENT/);
  });

  it('restarts an idle session with its conversation and keeps --model opus', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`);
    const results = await restart([candidateFor(await claudeReady(SESSION, pane))]);

    expect(results[0]).toMatchObject({ session_id: SESSION, outcome: 'restarted' });
    expect(readFileSync(join(state, 'args'), 'utf8').trim()).toBe(`--model opus --resume ${SESSION}`);
    expect(launcherLeftovers()).toEqual([]);
  }, 60_000);

  it('restarts a session run by a script that sets a trap and ends with claude, with the shell still above claude', async () => {
    startPane(`trap : TERM; claude --session-id ${SESSION} --model opus`);
    const pid = await claudeReady(SESSION, pane);
    // The trap is meant to keep the shell as the pane's process above claude, so the restart must accept the script by its last command.
    const panePid = Number(tmux(['display-message', '-p', '-t', pane, '#{pane_pid}']));
    expect(panePid).not.toBe(pid);

    const results = await restart([candidateFor(pid)]);

    expect(results[0]).toMatchObject({ session_id: SESSION, outcome: 'restarted' });
    expect(readFileSync(join(state, 'args'), 'utf8').trim()).toBe(`--model opus --resume ${SESSION}`);
  }, 60_000);

  it('leaves the pane alive with the same session, and the pane option unset as it was', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`);
    const results = await restart([candidateFor(await claudeReady(SESSION, pane))]);

    expect(results[0]).toMatchObject({ outcome: 'restarted' });

    expect(tmux(['display-message', '-p', '-t', pane, '#{pane_dead}'])).toBe('0');
    expect(tmux(['display-message', '-p', '-t', pane, '#{pane_id}'])).toBe(pane);
    expect(remainOnExit()).toBe('');
  }, 60_000);

  it('puts back the remain-on-exit the pane had before the restart', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`);
    tmux(['set-option', '-p', '-t', pane, 'remain-on-exit', 'failed']);
    const results = await restart([candidateFor(await claudeReady(SESSION, pane))]);

    expect(results[0]).toMatchObject({ outcome: 'restarted' });
    expect(remainOnExit()).toBe('failed');
  }, 60_000);

  it('restarts two sessions of one window at once, each in its own pane', async () => {
    writeTranscript(SECOND);
    startPane(`claude --session-id ${SESSION} --model opus`);
    const first = await claudeReady(SESSION, pane);
    const second = tmux(['split-window', '-d', '-P', '-F', '#{pane_id}', '-t', pane, `claude --session-id ${SECOND} --model opus`]);
    const secondPid = await claudeReady(SECOND, second);

    const results = await restart([candidateFor(first), candidateFor(secondPid, { sessionId: SECOND, tmuxPane: second })]);

    expect(results.map((item) => item.outcome)).toEqual(['restarted', 'restarted']);
    expect(tmux(['display-message', '-p', '-t', second, '#{pane_dead}'])).toBe('0');
  }, 60_000);

  it('restarts a session that sits at a shell prompt by typing the restart command there', async () => {
    startPane('/bin/bash --norc --noprofile -i');
    typeLine(`claude --session-id ${SESSION} --model opus`);
    const pid = await claudeReady(SESSION, pane);

    const results = await restart([candidateFor(pid)]);

    expect(results[0]).toMatchObject({ outcome: 'restarted' });
    expect(readFileSync(join(state, 'args'), 'utf8').trim()).toBe(`--model opus --resume ${SESSION}`);
  }, 60_000);

  it('restarts a session run in a subshell of a shell, and starts the restart in the session directory', async () => {
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere, { recursive: true });
    startPane('/bin/bash --norc --noprofile -i', { FAKE_RECORD_ENV: 'HOME' });
    typeLine(`cd ${elsewhere}`);
    typeLine(`(cd ${cwd} && claude --session-id ${SESSION} --model opus)`);
    const pid = await claudeReady(SESSION, pane);

    const results = await restart([candidateFor(pid)]);

    expect(results[0]).toMatchObject({ outcome: 'restarted' });
    expect(startEnvRecord().cwd).toBe(cwd);
  }, 60_000);

  it('restarts with the variables the session started with, and keeps them out of the pane command', async () => {
    const names = 'ANTHROPIC_API_KEY,GOOGLE_CLOUD_PROJECT,OMC_TEST_RC';
    startPane(`claude --session-id ${SESSION} --model opus`, {
      FAKE_RECORD_ENV: names,
      ANTHROPIC_API_KEY: SECRET,
      GOOGLE_CLOUD_PROJECT: 'omc-test-project',
      OMC_TEST_RC: 'rc-value',
    });
    const pid = await claudeReady(SESSION, pane);
    const before = startEnvRecord();

    const results = await restart([candidateFor(pid)]);

    expect(results[0]).toMatchObject({ outcome: 'restarted' });
    expect(startEnvRecord().env).toEqual(before.env);
    expect(tmux(['display-message', '-p', '-t', pane, '#{pane_start_command}'])).not.toContain(SECRET);
  }, 60_000);

  // `ps -E` on macOS escapes control bytes in a value, so a value with a new line comes back escaped there: Linux only.
  it.skipIf(process.platform !== 'linux')('restarts with a variable whose value has a new line, as the session had it', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`, {
      FAKE_RECORD_ENV: 'MULTILINE',
      MULTILINE: 'first\nsecond',
    });
    const pid = await claudeReady(SESSION, pane);
    const before = startEnvRecord();

    const results = await restart([candidateFor(pid)]);

    expect(results[0]).toMatchObject({ outcome: 'restarted' });
    expect(startEnvRecord().env).toEqual(before.env);
    expect(startEnvRecord().env.MULTILINE).toBe('first\nsecond');
  }, 60_000);

  it('restarts with the config directory and the AWS variable the session was started with', async () => {
    const otherConfig = join(root, 'other-config');
    writeTranscript(SESSION, otherConfig);
    startPane(`CLAUDE_CONFIG_DIR=${otherConfig} AWS_PROFILE=work claude --session-id ${SESSION} --model opus`, {
      FAKE_RECORD_ENV: 'CLAUDE_CONFIG_DIR,AWS_PROFILE',
    });
    const pid = await claudeReady(SESSION, pane);

    const results = await restart([
      candidateFor(pid, { configDir: otherConfig, envNames: [...paneNames, 'CLAUDE_CONFIG_DIR', 'AWS_PROFILE'] }),
    ]);

    expect(results[0]).toMatchObject({ outcome: 'restarted' });
    expect(startEnvRecord().env).toEqual({ CLAUDE_CONFIG_DIR: otherConfig, AWS_PROFILE: 'work' });
  }, 60_000);

  it('names the variables the new session does not get, without values, in the dry run, before /exit and after the restart', async () => {
    // The name is set by env(1), not by the shell: sh would drop a name that is not an identifier.
    startPane(`exec env 'OMC_TEST.DOTTED=${SECRET}' claude --session-id ${SESSION} --model opus`, {
      UID: '1000',
      PPID: '7',
      SHELLOPTS: 'errexit',
      BASHOPTS: 'extglob',
      BASH_VERSINFO: '5',
    });
    const pid = await claudeReady(SESSION, pane);
    const writes: string[] = [];
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    });
    try {
      const candidate = candidateFor(pid, { envNames: [...paneNames, 'OMC_TEST.DOTTED'] });
      const dry = await restart([candidate], { dryRun: true });
      expect(dry[0]).toMatchObject({ outcome: 'would-restart' });
      expect(notCarriedNames(dry[0].reason)).toEqual(['OMC_TEST.DOTTED', 'UID']);

      const results = await restart([candidate], { timing: SUCCESS_WAITS });

      expect(results[0]).toMatchObject({ outcome: 'restarted' });
      expect(notCarriedNames(results[0].reason)).toEqual(['OMC_TEST.DOTTED', 'UID']);
      const listed = writes.filter((line) => line.includes('not carried over'));
      expect(listed.map(notCarriedNames)).toEqual([['OMC_TEST.DOTTED', 'UID']]);
      const everything = [dry[0].reason, results[0].reason, ...writes].join('\n');
      expect(everything).not.toContain(SECRET);
    } finally {
      stderr.mockRestore();
    }
  }, 60_000);

  it('adds no line and no reason for a session whose variables all carry over', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`);
    const pid = await claudeReady(SESSION, pane);
    const writes: string[] = [];
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    });
    try {
      const results = await restart([candidateFor(pid)]);

      expect(results[0]).toMatchObject({ outcome: 'restarted', reason: '' });
      expect(writes.filter((line) => !line.startsWith(`omc: restarting ${SESSION}`))).toEqual([]);
    } finally {
      stderr.mockRestore();
    }
  }, 60_000);

  it('skips a busy session, and types no key', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`);
    const pid = await claudeReady(SESSION, pane);

    const results = await restart([candidateFor(pid, { status: 'busy' })]);

    expect(results[0]).toMatchObject({ outcome: 'skipped', reason: 'session is busy' });
    expect(keysTyped()).toBe('');
  }, 60_000);

  it('skips a session that the host reports busy when the restart reads it again, and types no key', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`);
    const pid = await claudeReady(SESSION, pane);
    setRowStatus(SESSION, 'busy');

    const results = await restart([candidateFor(pid)]);

    expect(results[0]).toMatchObject({ outcome: 'skipped', reason: 'session is busy' });
    expect(keysTyped()).toBe('');
    expect(processAlive(pid)).toBe(true);
    expect(launcherLeftovers()).toEqual([]);
  }, 60_000);

  it('skips the leader of a team, and types no key', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`);
    const pid = await claudeReady(SESSION, pane);
    writeTeam('alpha', { leader_pane_id: pane, workers: [] });

    const results = await restart([candidateFor(pid)]);

    expect(results[0]).toMatchObject({ outcome: 'skipped', reason: 'team leader' });
    expect(keysTyped()).toBe('');
  }, 60_000);

  it('skips a team worker that runs in a worktree of the team repository, and types no key', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`);
    const pid = await claudeReady(SESSION, pane);
    const worktree = join(root, 'worktree');
    gitIn(cwd, ['commit', '-q', '--allow-empty', '-m', 'init']);
    gitIn(cwd, ['worktree', 'add', '-q', worktree]);
    writeTeam('beta', { leader_pane_id: null, workers: [{ pane_id: pane }] });

    const results = await restart([candidateFor(pid, { cwd: worktree })]);

    expect(results[0]).toMatchObject({ outcome: 'skipped', reason: 'team worker' });
    expect(keysTyped()).toBe('');
  }, 60_000);

  it.skipIf(process.platform !== 'linux')('skips a team worker by the variable its process carries, and types no key', async () => {
    startPane(`OMC_TEAM_WORKER=1 claude --session-id ${SESSION} --model opus`);
    const pid = await claudeReady(SESSION, pane);

    const results = await restart([candidateFor(pid)]);

    expect(results[0]).toMatchObject({ outcome: 'skipped', reason: 'team worker' });
    expect(keysTyped()).toBe('');
  }, 60_000);

  it('skips a pane with a draft in its prompt, and types no key', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`);
    const pid = await claudeReady(SESSION, pane);
    tmux(['send-keys', '-t', pane, '-l', '--', 'draft text']);
    await waitFor(() => capture().includes('draft text'), 15_000);

    const results = await restart([candidateFor(pid)]);

    expect(results[0]).toMatchObject({ outcome: 'skipped', reason: 'unsent text in the prompt' });
    // The draft is typed by the test, so the session reads it: no key of OMC is among the bytes.
    expect(keysTyped()).toBe('draft text');
    expect(processAlive(pid)).toBe(true);
  }, 60_000);

  it('skips a session whose prompt is in shell mode, with no key typed', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`, { FAKE_PROMPT: '!' });
    const pid = await claudeReady(SESSION, pane);

    const results = await restart([candidateFor(pid)]);

    expect(results[0]).toMatchObject({ outcome: 'skipped', reason: 'shell mode is open' });
    expect(keysTyped()).toBe('');
  }, 60_000);

  it('skips a pane whose input lock another OMC process holds for longer than the wait, and types no key', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`);
    const pid = await claudeReady(SESSION, pane);
    let locked!: () => void;
    const acquired = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = withPaneInputLock(socket, pane, 1_000, async () => {
      locked();
      await held;
    });
    await acquired;
    try {
      const results = await restart([candidateFor(pid)]);

      expect(results[0]).toMatchObject({ outcome: 'skipped', reason: 'another OMC process is typing in this pane' });
      expect(keysTyped()).toBe('');
    } finally {
      release();
      await holder;
    }
  }, 60_000);

  it('skips a pane that another session of the host shares, and types no key', async () => {
    // The shell runs a background sleep, so the pane has a second child besides claude; its row is written as a second session.
    startPane(`sleep 60 & claude --session-id ${SESSION} --model opus`);
    const pid = await claudeReady(SESSION, pane);
    const panePid = Number(tmux(['display-message', '-p', '-t', pane, '#{pane_pid}']));
    const sleepPid = execFileSync('pgrep', ['-P', String(panePid)], { encoding: 'utf8', windowsHide: true })
      .split('\n')
      .map((line) => Number(line.trim()))
      .find((id) => Number.isInteger(id) && id > 0 && id !== pid);
    if (sleepPid === undefined) throw new Error('no second child in the pane');
    writeFileSync(join(rowsDir(), `${sleepPid}.json`), JSON.stringify({
      sessionId: SECOND, pid: sleepPid, cwd, kind: 'interactive', status: 'idle',
    }));

    const results = await restart([candidateFor(pid)]);

    expect(results[0]).toMatchObject({ outcome: 'skipped', reason: 'another session is in this pane' });
    expect(keysTyped()).toBe('');
  }, 60_000);

  it('skips a pane in copy mode before /exit, and types no key', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`);
    const pid = await claudeReady(SESSION, pane);
    tmux(['copy-mode', '-t', pane]);

    const results = await restart([candidateFor(pid)]);

    expect(results[0]).toMatchObject({ outcome: 'skipped', reason: 'the pane is in copy or choose mode' });
    expect(keysTyped()).toBe('');
  }, 60_000);

  it('skips a pane that is synchronized with another pane, and types no key to either', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`);
    const pid = await claudeReady(SESSION, pane);
    const second = tmux(['split-window', '-d', '-P', '-F', '#{pane_id}', '-t', pane, `claude --session-id ${SECOND} --model opus`]);
    await claudeReady(SECOND, second);
    tmux(['set-option', '-w', '-t', pane, 'synchronize-panes', 'on']);

    const results = await restart([candidateFor(pid)]);

    expect(results[0]).toMatchObject({ outcome: 'skipped', reason: 'the pane is synchronized with other panes' });
    expect(keysTyped()).toBe('');
  }, 60_000);

  it('skips a pane of tmux older than 3.1, because it cannot set the pane option, and types no key', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`);
    const pid = await claudeReady(SESSION, pane);
    const realTmux = execFileSync('sh', ['-c', 'command -v tmux'], { encoding: 'utf8', windowsHide: true }).trim();
    const wrapBin = join(root, 'tmux-wrap');
    mkdirSync(wrapBin, { recursive: true });
    writeFileSync(join(wrapBin, 'tmux'), `#!/bin/sh
case " $* " in
  *" show-options -p "*) echo "unknown flag -p" >&2; exit 1;;
esac
exec '${realTmux}' "$@"
`);
    chmodSync(join(wrapBin, 'tmux'), 0o755);
    const savedPath = process.env.PATH;
    process.env.PATH = `${wrapBin}${delimiter}${savedPath ?? ''}`;
    let results: RestartResult[];
    try {
      results = await restart([candidateFor(pid)]);
    } finally {
      restoreEnv('PATH', savedPath);
    }

    expect(results[0]).toMatchObject({ outcome: 'skipped', reason: 'needs tmux 3.1 or newer' });
    expect(keysTyped()).toBe('');
  }, 60_000);

  it('with dryRun lists the restart and changes nothing in the pane', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`);
    const pid = await claudeReady(SESSION, pane);

    const results = await restart([candidateFor(pid)], { dryRun: true });

    expect(results[0]).toMatchObject({ outcome: 'would-restart', reason: '' });
    expect(keysTyped()).toBe('');
    expect(remainOnExit()).toBe('');
    expect(processAlive(pid)).toBe(true);
  }, 60_000);

  it('skips a session without a conversation message, with no key typed, in a dry run too', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`);
    const pid = await claudeReady(SESSION, pane);
    rmSync(join(home, '.claude'), { recursive: true, force: true });

    const dry = await restart([candidateFor(pid)], { dryRun: true });
    const real = await restart([candidateFor(pid)]);

    expect(dry[0]).toMatchObject({ outcome: 'skipped' });
    expect(real[0]).toMatchObject({ outcome: 'skipped' });
    expect(keysTyped()).toBe('');
  }, 60_000);

  it('skips a session whose directory is gone, with no key typed, in a dry run too', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`);
    const pid = await claudeReady(SESSION, pane);
    const gone = join(root, 'gone');

    const dry = await restart([candidateFor(pid, { cwd: gone })], { dryRun: true });
    const real = await restart([candidateFor(pid, { cwd: gone })]);

    expect(dry[0]).toMatchObject({ outcome: 'skipped', reason: 'the directory of the session is gone' });
    expect(real[0]).toMatchObject({ outcome: 'skipped', reason: 'the directory of the session is gone' });
    expect(keysTyped()).toBe('');
  }, 60_000);

  it('skips a session whose program file is gone, with no key typed, in a dry run too', async () => {
    // The pane runs its own copy of claude; the host keeps reading the copy on the PATH, which stays in place.
    const prog = join(root, 'prog');
    mkdirSync(prog, { recursive: true });
    writeFileSync(join(prog, 'claude'), FAKE_CLAUDE);
    chmodSync(join(prog, 'claude'), 0o755);
    startPane(`${join(prog, 'claude')} --session-id ${SESSION} --model opus`);
    const pid = await claudeReady(SESSION, pane);
    rmSync(join(prog, 'claude'));

    const dry = await restart([candidateFor(pid)], { dryRun: true });
    const real = await restart([candidateFor(pid)]);

    expect(dry[0]).toMatchObject({ outcome: 'skipped' });
    expect(dry[0].reason).toContain('claude --version does not run');
    expect(real[0]).toMatchObject({ outcome: 'skipped' });
    expect(real[0].reason).toContain('claude --version does not run');
    expect(keysTyped()).toBe('');
  }, 60_000);

  it('skips a session that is not the last command of its pane, and types no key', async () => {
    startPane(`bash -c 'claude --session-id ${SESSION} --model opus; read -r line; printf %s "$line" > swallowed; sleep 600'`);
    const pid = await claudeReady(SESSION, pane);

    const results = await restart([candidateFor(pid)]);

    expect(results[0]).toMatchObject({ outcome: 'skipped' });
    expect(keysTyped()).toBe('');
    expect(existsSync(join(cwd, 'swallowed'))).toBe(false);
  }, 60_000);

  it('does not start a restart in a pane where another command runs after claude, and types no text to it', async () => {
    startPane('/bin/bash --norc --noprofile -i');
    typeLine(`claude --session-id ${SESSION} --model opus; cat > task.txt`);
    const pid = await claudeReady(SESSION, pane);

    const results = await restart([candidateFor(pid)], { timing: QUICK });

    expect(results[0]).toMatchObject({ outcome: 'not-restarted' });
    expect(results[0].reason).toContain('the shell of the pane did not come back to its prompt');
    expect(launcherLeftovers()).toEqual([]);
    expect(keysTyped()).toContain('/exit\r');
    const task = existsSync(join(cwd, 'task.txt')) ? readFileSync(join(cwd, 'task.txt'), 'utf8') : '';
    expect(task).toBe('');
  }, 60_000);

  it('does not restart a session whose subshell runs a command after claude ends, and types no key into that command', async () => {
    startPane('/bin/bash --norc --noprofile -i');
    typeLine(`(claude --session-id ${SESSION} --model opus; cat > task.txt)`);
    const pid = await claudeReady(SESSION, pane);

    const results = await restart([candidateFor(pid)], { timing: QUICK });

    expect(results[0]).toMatchObject({ outcome: 'not-restarted' });
    expect(results[0].reason).toContain('the shell of the pane did not come back to its prompt');
    expect(launcherLeftovers()).toEqual([]);
    expect(keysTyped()).toContain('/exit\r');
    // `cat` still reads the terminal: the line typed now reaches it, and no restart command reached it before.
    typeLine('user line');
    await waitFor(() => existsSync(join(cwd, 'task.txt')) && readFileSync(join(cwd, 'task.txt'), 'utf8').trim() === 'user line', 15_000);
  }, 60_000);

  it('does not restart a session whose subshell reads a line after claude ends, and types no key into the read', async () => {
    startPane('/bin/bash --norc --noprofile -i');
    typeLine(`(claude --session-id ${SESSION} --model opus; read -r line; printf %s "$line" > swallowed)`);
    const pid = await claudeReady(SESSION, pane);

    const results = await restart([candidateFor(pid)], { timing: QUICK });

    expect(results[0]).toMatchObject({ outcome: 'not-restarted' });
    expect(results[0].reason).toContain('the shell of the pane did not come back to its prompt');
    expect(launcherLeftovers()).toEqual([]);
    expect(keysTyped()).toContain('/exit\r');
    // `read` still waits for the terminal: the line typed now is its input, and no restart command was typed before it.
    typeLine('user line');
    await waitFor(() => existsSync(join(cwd, 'swallowed')) && readFileSync(join(cwd, 'swallowed'), 'utf8') === 'user line', 15_000);
  }, 60_000);

  it('waits for a pane in copy mode after /exit to leave it, then restarts the session', async () => {
    startPane('/bin/bash --norc --noprofile -i', { FAKE_EXIT_DELAY_MS: '2000' });
    typeLine(`claude --session-id ${SESSION} --model opus`);
    const pid = await claudeReady(SESSION, pane);
    const running = restart([candidateFor(pid)], { timing: { exitWaitMs: 15_000, shellWaitMs: 15_000 } });
    await waitFor(() => keysTyped().includes('\r'), 15_000);
    tmux(['copy-mode', '-t', pane]);
    // The session ends while the pane is in copy mode; the restart waits there until the mode is left.
    await waitFor(() => !processAlive(pid), 15_000);
    tmux(['send-keys', '-t', pane, '-X', 'cancel']);

    const results = await running;

    expect(results[0]).toMatchObject({ outcome: 'restarted' });
    expect(readFileSync(join(state, 'args'), 'utf8').trim()).toBe(`--model opus --resume ${SESSION}`);
  }, 60_000);

  it('leaves a session that is busy in background work, cancels the exit, and restores the pane option', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`, { FAKE_BACKGROUND: '1' });
    const pid = await claudeReady(SESSION, pane);

    const results = await restart([candidateFor(pid)], { timing: QUICK });

    expect(results[0]).toMatchObject({ outcome: 'skipped' });
    expect(results[0].reason).toContain('background work is running; restart cancelled');
    expect(launcherLeftovers()).toEqual([]);
    expect(keysTyped()).toBe('/exit\r\x1b');
    expect(processAlive(pid)).toBe(true);
    expect(remainOnExit()).toBe('');
  }, 60_000);

  it('leaves a session that does not exit, with the option on and the command to resume it by hand', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`, { FAKE_IGNORE_EXIT: '1' });
    const pid = await claudeReady(SESSION, pane);

    const results = await restart([candidateFor(pid)], { timing: QUICK });

    expect(results[0]).toMatchObject({ outcome: 'left' });
    expect(results[0].reason).toContain('did not exit within');
    expect(results[0].reason).toContain(AFTER_END);
    expect(results[0].reason).not.toContain('restart it by hand');
    expect(results[0].reason).toContain(`--resume '${SESSION}'`);
    expect(results[0].reason).toContain('remain-on-exit');
    expect(processAlive(pid)).toBe(true);
    expect(remainOnExit()).toBe('on');
    expect(launcherLeftovers()).toEqual([]);
  }, 60_000);

  it('types /exit once the field draws it late, and restarts the session', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`, { FAKE_REDRAW_DELAY_MS: '300' });
    const pid = await claudeReady(SESSION, pane);

    const results = await restart([candidateFor(pid)]);

    expect(results[0]).toMatchObject({ outcome: 'restarted' });
    expect(keysTyped()).toContain('/exit');
  }, 60_000);

  it('skips a session whose /exit gains text in the field before Enter, and sends no Enter', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`, { FAKE_APPEND_ON_EXIT: '1' });
    const pid = await claudeReady(SESSION, pane);

    const results = await restart([candidateFor(pid)]);

    expect(results[0]).toMatchObject({ outcome: 'skipped' });
    expect(results[0].reason).toContain('the prompt changed while typing');
    expect(results[0].reason).toContain('may still hold /exit');
    expect(keysTyped()).toBe('/exit');
    expect(capture()).toContain('/exit x');
    expect(processAlive(pid)).toBe(true);
    expect(launcherLeftovers()).toEqual([]);
  }, 60_000);

  it('does not restart a session that is not the process of its pane, and types no key', async () => {
    const outside = spawn('sleep', ['60']);
    try {
      startPane(`claude --session-id ${SESSION} --model opus`);
      await claudeReady(SESSION, pane);
      if (outside.pid === undefined) throw new Error('no pid for the outside process');

      const results = await restart([candidateFor(outside.pid)]);

      expect(results[0]).toMatchObject({ outcome: 'skipped', reason: 'session is not in this pane' });
      expect(keysTyped()).toBe('');
    } finally {
      outside.kill();
    }
  }, 60_000);

  it('does not restart the session that runs the command, and types no key', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`);
    const pid = await claudeReady(SESSION, pane);
    const env = { ...testEnv(), CLAUDE_CODE_SESSION_ID: SESSION };

    const results = await restart([candidateFor(pid)], { env });

    expect(results[0]).toMatchObject({ outcome: 'skipped', reason: 'this is the session that runs the command' });
    expect(keysTyped()).toBe('');
  }, 60_000);

  it('does not confirm a restart whose session does not come back, and keeps the pane option on', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`, { FAKE_FAIL_RESUME: '1' });
    const pid = await claudeReady(SESSION, pane);

    const results = await restart([candidateFor(pid)], { timing: QUICK });

    expect(results[0]).toMatchObject({ outcome: 'not-restarted' });
    expect(results[0].reason).toContain(CHECK_PANE);
    expect(tmux(['display-message', '-p', '-t', pane, '#{pane_dead}'])).toBe('1');
    expect(remainOnExit()).toBe('on');
    expect(processAlive(pid)).toBe(false);
    expect(launcherLeftovers()).toEqual([]);
  }, 60_000);

  it('does not confirm a restart whose session row is gone after its first read, and keeps the pane option on', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`, { FAKE_VANISH_ROW: '1' });
    const pid = await claudeReady(SESSION, pane);

    const results = await restart([candidateFor(pid)], { timing: QUICK });

    expect(results[0]).toMatchObject({ outcome: 'not-restarted' });
    expect(results[0].reason).toContain(CHECK_PANE);
    expect(remainOnExit()).toBe('on');
    expect(launcherLeftovers()).toEqual([]);
  }, 60_000);

  it('sends the keys of /exit and Enter, and Escape only for background work', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`);
    const pid = await claudeReady(SESSION, pane);

    const results = await restart([candidateFor(pid)]);

    expect(results[0]).toMatchObject({ outcome: 'restarted' });
    expect(keysTyped().startsWith('/exit\r')).toBe(true);
    expect(keysTyped()).not.toContain('\x1b');
  }, 60_000);

  it('skips a session that a script runs in the pane, with no key typed', async () => {
    // The script runs more commands after claude, so the pane's shell does not end with claude.
    writeFileSync(join(cwd, 'run.sh'), `claude --session-id ${SESSION} --model opus\nsleep 600\n`);
    startPane('exec bash ./run.sh');
    const pid = await claudeReady(SESSION, pane);

    const results = await restart([candidateFor(pid)]);

    expect(results[0]).toMatchObject({ outcome: 'skipped' });
    expect(results[0].reason).toContain('a script or a program that is not a shell runs above claude');
    expect(keysTyped()).toBe('');
    expect(processAlive(pid)).toBe(true);
  }, 60_000);

  it('restarts a session run in a shell started inside another shell, and types the restart there', async () => {
    startPane('/bin/bash --norc --noprofile -i');
    typeLine('bash --norc --noprofile -i');
    typeLine(`claude --session-id ${SESSION} --model opus`);
    const pid = await claudeReady(SESSION, pane);

    const results = await restart([candidateFor(pid)], { timing: SUCCESS_WAITS });

    expect(results[0]).toMatchObject({ outcome: 'restarted' });
    expect(readFileSync(join(state, 'args'), 'utf8').trim()).toBe(`--model opus --resume ${SESSION}`);
  }, 60_000);

  it('ends a line the user left unfinished in the shell, so the restart command does not run with it', async () => {
    startPane('/bin/bash --norc --noprofile -i', { FAKE_EXIT_DELAY_MS: '2000' });
    typeLine(`claude --session-id ${SESSION} --model opus`);
    const pid = await claudeReady(SESSION, pane);
    const running = restart([candidateFor(pid)], { timing: { exitWaitMs: 15_000, shellWaitMs: 15_000 } });
    // The fake holds its input from /exit on, so the text waits in the terminal for the shell and is typed while claude still runs.
    await waitFor(() => keysTyped().includes('\r'), 15_000);
    tmux(['send-keys', '-t', pane, '-l', '--', ': > unfinished.txt;']);

    const results = await running;

    expect(results[0]).toMatchObject({ outcome: 'restarted' });
    expect(existsSync(join(cwd, 'unfinished.txt'))).toBe(false);
    expect(readFileSync(join(state, 'args'), 'utf8').trim()).toBe(`--model opus --resume ${SESSION}`);
  }, 60_000);

  it('stops before Enter when interrupted after /exit is typed, removes the text, and leaves the session as it is', async () => {
    // The field draws late, so the interrupt lands while /exit is typed but not yet drawn.
    startPane(`claude --session-id ${SESSION} --model opus`, { FAKE_REDRAW_DELAY_MS: '1000' });
    const pid = await claudeReady(SESSION, pane);
    const controller = new AbortController();
    const running = restart([candidateFor(pid)], { signal: controller.signal });
    await waitFor(() => keysTyped().includes('/exit'), 15_000);
    controller.abort();

    const [result] = await running;

    expect(result).toMatchObject({ outcome: 'skipped' });
    expect(result.reason).toContain('restart interrupted before Enter');
    expect(result.reason).toContain('the /exit typed into the pane was removed');
    expect(keysTyped()).not.toContain('\r');
    expect(capture()).not.toContain('/exit');
    expect(processAlive(pid)).toBe(true);
    expect(remainOnExit()).toBe('');
    expect(launcherLeftovers()).toEqual([]);
  }, 60_000);

  it('removes an /exit that the session did not take from the prompt, and does not say it is still there', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`, { FAKE_SWALLOW_ENTER: '1' });
    const pid = await claudeReady(SESSION, pane);

    const results = await restart([candidateFor(pid)], { timing: QUICK });

    expect(results[0]).toMatchObject({ outcome: 'left' });
    expect(results[0].reason).toContain('did not exit within');
    expect(results[0].reason).not.toContain('may still hold');
    expect(capture()).not.toContain('/exit');
    expect(processAlive(pid)).toBe(true);
    expect(launcherLeftovers()).toEqual([]);
  }, 60_000);

  it('sends no Enter when the pane enters copy mode after /exit is typed, and leaves the session', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`, { FAKE_REDRAW_DELAY_MS: '1000' });
    const pid = await claudeReady(SESSION, pane);
    // In vi mode Enter leaves copy mode, so an Enter sent there would show as the pane leaving it.
    tmux(['set-option', '-w', '-t', pane, 'mode-keys', 'vi']);
    const running = restart([candidateFor(pid)], { timing: QUICK });
    await waitFor(() => keysTyped().includes('/exit'), 15_000);
    tmux(['copy-mode', '-t', pane]);

    const results = await running;

    expect(results[0]).toMatchObject({ outcome: 'left' });
    expect(keysTyped()).toBe('/exit');
    expect(results[0].reason).toContain('may still hold /exit');
    expect(tmux(['display-message', '-p', '-t', pane, '#{pane_in_mode}'])).toBe('1');
    expect(processAlive(pid)).toBe(true);
    expect(launcherLeftovers()).toEqual([]);
  }, 60_000);

  it('names the /exit that stays in the prompt when background work keeps the session running', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`, { FAKE_STUCK_EXIT: '1' });
    const pid = await claudeReady(SESSION, pane);

    const results = await restart([candidateFor(pid)], { timing: QUICK });

    expect(results[0]).toMatchObject({ outcome: 'left' });
    expect(results[0].reason).toContain('may still hold /exit');
    expect(capture()).toContain('/exit');
    expect(processAlive(pid)).toBe(true);
    expect(launcherLeftovers()).toEqual([]);
  }, 60_000);

  it('leaves a session whose exit opens a dialog with text in the prompt, and names the dialog', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`, { FAKE_DIALOG: '1' });
    const pid = await claudeReady(SESSION, pane);

    const results = await restart([candidateFor(pid)], { timing: QUICK });

    expect(results[0]).toMatchObject({ outcome: 'left' });
    expect(results[0].reason).toContain('an exit dialog is open in pane');
    expect(keysTyped()).toBe('/exit\r\x1b');
    expect(capture()).toContain('dialog text');
    expect(processAlive(pid)).toBe(true);
    expect(launcherLeftovers()).toEqual([]);
  }, 60_000);

  it('does not start a session after an interrupt, and leaves the session that was in progress to finish', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`);
    const pid = await claudeReady(SESSION, pane);
    const controller = new AbortController();
    const running = restart([candidateFor(pid)], { signal: controller.signal });
    await waitFor(() => keysTyped().includes('\r'), 15_000);
    controller.abort();

    const [first] = await running;

    expect(first).toMatchObject({ outcome: 'restarted' });
    const second = tmux(['split-window', '-d', '-P', '-F', '#{pane_id}', '-t', pane, `claude --session-id ${SECOND} --model opus`]);
    const secondPid = await claudeReady(SECOND, second);
    const [next] = await restart([candidateFor(secondPid, { sessionId: SECOND, tmuxPane: second })], { signal: controller.signal });

    expect(next).toMatchObject({ outcome: 'skipped', reason: 'restart interrupted before /exit; left as it is' });
    expect(capture(second)).not.toContain('/exit');
    expect(processAlive(secondPid)).toBe(true);
  }, 60_000);

  it('prints the command that resumes the session by hand, with the condition that makes it needed, before /exit', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`);
    const pid = await claudeReady(SESSION, pane);
    const writes: string[] = [];
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    });
    let results: RestartResult[];
    try {
      results = await restart([candidateFor(pid)]);
    } finally {
      stderr.mockRestore();
    }

    expect(results[0]).toMatchObject({ outcome: 'restarted' });
    const line = writes.find((text) => text.startsWith(`omc: restarting ${SESSION} in pane ${pane};`));
    expect(line).toContain('; if it does not come back there and no session of it runs, resume it with: cd ');
    expect(line).toContain(`--resume '${SESSION}'`);
  }, 60_000);

  it('stops a restart at the line printed before /exit, sends no key, and leaves the session as it is', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`);
    const pid = await claudeReady(SESSION, pane);
    const controller = new AbortController();
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      // The interrupt lands after the restart has announced itself and before /exit is sent.
      if (String(chunk).startsWith(`omc: restarting ${SESSION}`)) controller.abort();
      return true;
    });
    let results: RestartResult[];
    try {
      results = await restart([candidateFor(pid)], { signal: controller.signal });
    } finally {
      stderr.mockRestore();
    }

    expect(results[0]).toMatchObject({ outcome: 'skipped', reason: 'restart interrupted before /exit; left as it is' });
    expect(keysTyped()).toBe('');
    expect(remainOnExit()).toBe('');
    expect(processAlive(pid)).toBe(true);
    expect(launcherLeftovers()).toEqual([]);
  }, 60_000);

  it('stops a restart in a copy mode entered after /exit is typed, names /exit as possibly still there, and leaves no start file', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`, { FAKE_REDRAW_DELAY_MS: '1000' });
    const pid = await claudeReady(SESSION, pane);
    const controller = new AbortController();
    const running = restart([candidateFor(pid)], { signal: controller.signal });
    await waitFor(() => keysTyped().includes('/exit'), 15_000);
    tmux(['copy-mode', '-t', pane]);
    controller.abort();

    const [result] = await running;

    expect(result).toMatchObject({ outcome: 'skipped' });
    expect(result.reason).toContain('restart interrupted before Enter');
    expect(result.reason).toContain('may still hold /exit');
    expect(result.reason).not.toContain('was removed');
    expect(keysTyped()).toBe('/exit');
    expect(processAlive(pid)).toBe(true);
    expect(launcherLeftovers()).toEqual([]);
  }, 60_000);

  it('restarts a session whose shell takes options with a value before its -c script', async () => {
    startPane(`exec bash -euo pipefail -c 'trap : TERM; claude --session-id ${SESSION} --model opus'`);
    const pid = await claudeReady(SESSION, pane);

    const results = await restart([candidateFor(pid)], { timing: SUCCESS_WAITS });

    expect(results[0]).toMatchObject({ session_id: SESSION, outcome: 'restarted' });
    expect(readFileSync(join(state, 'args'), 'utf8').trim()).toBe(`--model opus --resume ${SESSION}`);
    expect(launcherLeftovers()).toEqual([]);
  }, 60_000);

  it('skips a session when its remain-on-exit cannot be set, types no key, and leaves no start file', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`);
    const pid = await claudeReady(SESSION, pane);

    const results = await withTmuxFault('remain-on-exit on', false, () => restart([candidateFor(pid)], { timing: QUICK }));

    expect(results[0]).toMatchObject({ outcome: 'skipped', reason: 'remain-on-exit cannot be set' });
    expect(keysTyped()).toBe('');
    expect(processAlive(pid)).toBe(true);
    expect(launcherLeftovers()).toEqual([]);
  }, 60_000);

  it('reports a pane that cannot be respawned, and leaves no start file', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`);
    const pid = await claudeReady(SESSION, pane);

    const results = await withTmuxFault('respawn-pane', false, () => restart([candidateFor(pid)], { timing: QUICK }));

    expect(results[0]).toMatchObject({ outcome: 'not-restarted' });
    expect(results[0].reason).toContain('the pane cannot be respawned');
    expect(keysTyped()).toContain('/exit\r');
    expect(launcherLeftovers()).toEqual([]);
  }, 60_000);

  it('reports a restart command that cannot be typed into the shell, and leaves no start file', async () => {
    startPane('/bin/bash --norc --noprofile -i');
    typeLine(`claude --session-id ${SESSION} --model opus`);
    const pid = await claudeReady(SESSION, pane);

    const results = await withTmuxFault('C-c', false, () => restart([candidateFor(pid)], { timing: QUICK }));

    expect(results[0]).toMatchObject({ outcome: 'not-restarted' });
    expect(results[0].reason).toContain('the restart command cannot be typed into the pane');
    expect(launcherLeftovers()).toEqual([]);
  }, 60_000);

  it('reports a restart that fails on a tmux call as failed, types no key, and leaves no start file', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`);
    const pid = await claudeReady(SESSION, pane);

    const results = await withTmuxFault(`send-keys -t ${pane} -l --`, false, () => restart([candidateFor(pid)], { timing: QUICK }));

    expect(results[0]).toMatchObject({ outcome: 'not-restarted' });
    expect(results[0].reason).toContain('restart failed: ');
    expect(keysTyped()).toBe('');
    expect(processAlive(pid)).toBe(true);
    expect(launcherLeftovers()).toEqual([]);
  }, 60_000);

  it('removes the start file when the restart command never reaches the pane', async () => {
    startPane('/bin/bash --norc --noprofile -i');
    typeLine(`claude --session-id ${SESSION} --model opus`);
    const pid = await claudeReady(SESSION, pane);

    // The tmux call that types the start file does nothing and reports success, so the session never starts.
    const results = await withTmuxFault('restart.sh', true, () => restart([candidateFor(pid)], { timing: QUICK }));

    expect(results[0]).toMatchObject({ outcome: 'not-restarted' });
    expect(results[0].reason).toContain('restart not confirmed in pane');
    expect(launcherLeftovers()).toEqual([]);
  }, 60_000);

  it('skips a session whose start file cannot be written, before /exit', async () => {
    startPane(`claude --session-id ${SESSION} --model opus`);
    const pid = await claudeReady(SESSION, pane);

    process.env.TMPDIR = join(root, 'missing');
    let results: RestartResult[];
    try {
      results = await restart([candidateFor(pid)], { timing: QUICK });
    } finally {
      process.env.TMPDIR = tmpDir;
    }

    expect(results[0]).toMatchObject({ outcome: 'skipped', reason: 'the restart file cannot be written' });
    expect(keysTyped()).toBe('');
    expect(processAlive(pid)).toBe(true);
  }, 60_000);

  it('skips a session in a shell pane whose start file path has a space, before /exit, and leaves no start file', async () => {
    const spaced = join(root, 'tmp with space');
    mkdirSync(spaced, { recursive: true });
    startPane('/bin/bash --norc --noprofile -i');
    typeLine(`claude --session-id ${SESSION} --model opus`);
    const pid = await claudeReady(SESSION, pane);

    process.env.TMPDIR = spaced;
    let results: RestartResult[];
    try {
      results = await restart([candidateFor(pid)], { timing: QUICK });
    } finally {
      process.env.TMPDIR = tmpDir;
    }

    expect(results[0]).toMatchObject({ outcome: 'skipped', reason: 'the restart file path cannot be typed into the pane' });
    expect(keysTyped()).toBe('');
    expect(launcherLeftovers(spaced)).toEqual([]);
  }, 60_000);

  it('removes the start file when the pane is synchronized while the session exits, so no restart key reaches the shell', async () => {
    startPane('/bin/bash --norc --noprofile -i', { FAKE_EXIT_DELAY_MS: '2000' });
    typeLine(`claude --session-id ${SESSION} --model opus`);
    const pid = await claudeReady(SESSION, pane);
    const running = restart([candidateFor(pid)], { timing: { exitWaitMs: 15_000, shellWaitMs: 15_000, confirmWaitMs: 5_000 } });
    // Enter is sent, and the session is still running for its delay: the pane is synchronized before the restart command is typed.
    await waitFor(() => keysTyped().includes('\r'), 15_000);
    tmux(['set-option', '-w', '-t', pane, 'synchronize-panes', 'on']);
    await waitFor(() => !processAlive(pid), 15_000);

    const [result] = await running;

    expect(result).toMatchObject({ outcome: 'not-restarted' });
    expect(result.reason).toContain('restart not confirmed in pane');
    expect(launcherLeftovers()).toEqual([]);
  }, 60_000);
});
