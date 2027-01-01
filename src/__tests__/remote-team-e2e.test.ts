/**
 * A team with one worker on another computer, from its start to its shutdown. The leader runs `omc team 1:claude,1:codex@build` with
 * the OMC CLI of bridge/cli.cjs in a tmux server of its own; the host runs its runner (scripts/remote-serve.mjs) in its own home, as the
 * forced command of an ssh key does. A fake ssh stands for the connection, and fake agents stand for claude and codex. Each agent prints
 * the idle prompt; on the startup command it claims its task with `omc team api claim-task` and finishes it with the completion command
 * of its inbox. The host agent also runs the shell commands the test queues in its command folder, so the test makes commits and messages
 * on the host the way an agent would. Each stage is one test, in order, so a failing stage names the step that broke. The package is built
 * before the tests: both sides load dist/team, and the leader starts bridge/cli.cjs. Skipped on Windows and without tmux.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'child_process';
import { createHash } from 'crypto';
import { once } from 'events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, type Dirent } from 'fs';
import { tmpdir } from 'os';
import { basename, delimiter, dirname, isAbsolute, join, relative, sep } from 'path';
import { removeWithPushGuards } from '../team/__tests__/push-guard-cleanup.js';
import { readTeamConfig } from '../team/monitor.js';
import { readRemoteLink } from '../team/remote-link.js';
import { OmcPaths } from '../lib/worktree-paths.js';
import { absPath, TeamPaths, teamStateRoot } from '../team/state-paths.js';
import { currentProcessStartIdentity } from '../team/team-owner-epoch.js';
import { teamListTasks } from '../team/team-ops.js';
import { privateTmuxSocketDirectory } from '../team/tmux-session.js';
import type { TeamTask } from '../team/types.js';

const REPO_ROOT = join(import.meta.dirname, '../..');
const OMC_CLI = join(REPO_ROOT, 'bridge/cli.cjs');
const RUNTIME_CLI = join(REPO_ROOT, 'bridge/runtime-cli.cjs');
const REMOTE_SERVE = join(REPO_ROOT, 'scripts/remote-serve.mjs');
const BUILT_HOST_RUN = join(REPO_ROOT, 'dist/team/remote-host-run.js');
const HOST = 'build';
const GRANT = 'b';
const LOCAL = 'worker-1';
const REMOTE = 'worker-2';
const TASK = 'Fix the login tests on the build host';
const LEADER_SESSION = 'sessionA-0001';
const NEXT_SESSION = 'sessionB-0002';
const HOST_TMUX_SOCKET = 'omc-remote';
const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};
/** What a leader must not inherit from the shell that runs the suite: it would name another session, pane, worker or multiplexer surface. */
const INHERITED_LEADER_ENV = [
  'TMUX',
  'TMUX_PANE',
  'TMUX_TMPDIR',
  'CLAUDE_JOB_DIR',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDECODE_SESSION_ID',
  'OMC_SESSION_ID',
  'OMC_WORKER_LAUNCH_ATTEMPT_ID',
  'OMC_TEAM_WORKER',
  'OMC_TEAM_NAME',
  'SSH_ORIGINAL_COMMAND',
  'CMUX_SURFACE_ID',
];
/** The longest wait for a condition. Each check decides the outcome; the bound only ends a wait that never holds. */
const WAIT_MS = 120_000;
const POLL_MS = 100;
/**
 * The longest one stage may take. The eleven stages of this file run one after another, so together they may take up to eleven times this limit,
 * and that sum is what the test-shard CI job has to fit: its 60-minute limit covers the whole shard, this file included.
 */
const STAGE_MS = 300_000;
const TMUX_AGENT = process.platform !== 'win32' && spawnSync('tmux', ['-V']).status === 0;

/** The messages the test sends from the host, each with its own body so the leader's copy of it can be found. */
const BODY_WORK = 'work message sent before the link drops';
const BODY_LAST = 'last second message sent before the team closes';
const BODY_LEADER = 'message from the leader while the link is down';
const BODY_OUTAGE = 'message sent while the link is down';
const BODY_TAKEOVER = 'message sent after the team was taken over';
/** Removing the fixture may meet a process that still writes into it: the removal is retried this often before it fails. */
const REMOVE_ATTEMPTS = 20;
const REMOVE_RETRY_MS = 250;
/** The longest the fixture's processes may take to end once they are signalled. */
const PROCESS_END_MS = 10_000;
/** How often the panes of the leader are read while the first stage starts the team. */
const SCREEN_POLL_MS = 1_000;
/** How long `omc team api send-message` on the host waits for the leader's reply before it answers queued. The CLI takes no other wait. */
const HOST_REPLY_WAIT_MS = 90_000;
/** A message from the host ends after that reply wait. Its margin is a limit of its own, apart from the waits of the conditions. */
const MESSAGE_MS = HOST_REPLY_WAIT_MS + WAIT_MS;
/** The failure report keeps the end of each file, the last lines of each screen, and a bounded number of names. */
const REPORT_FILE_CHARS = 1_500;
const REPORT_SCREEN_LINES = 40;
const REPORT_LINE_CHARS = 200;
const REPORT_LIST_MAX = 20;
/** The whole failure report is cut at this length, so one failing run cannot flood the log. */
const REPORT_MAX_CHARS = 40_000;
/** Keys whose values are never printed: they can hold a secret or the environment of a process. */
const SECRET_KEY = /env|token|secret|passw|auth|credential/i;

/**
 * The agent the fake panes run. It prints the idle prompt; on the startup command it reads its inbox, claims its task and completes it
 * with the team API, as the inbox tells it. A host agent (--commands) also runs the shell commands queued in that folder, once each, and
 * writes their output and exit code next to each command. An agent with --hold keeps its claim in the hold folder, and completes the task
 * only once the release file of that folder exists; then it stays idle. The source is plain JavaScript, written to the fixture as fake-agent.mjs.
 */
const FAKE_AGENT_SOURCE = String.raw`import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

const IDLE_PROMPT = '❯ ';
const args = process.argv.slice(2);

function option(name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

const errorLog = option('--error-log');
const holdDir = option('--hold');

function fail(message) {
  if (errorLog !== undefined) appendFileSync(errorLog, message + '\n');
  process.stdout.write('\nfake agent failed: ' + message + '\n');
  process.exit(1);
}

function expandStateRoot(path) {
  return path.replace(/^\$OMC_TEAM_STATE_ROOT/, process.env.OMC_TEAM_STATE_ROOT ?? '');
}

function runTeamApi(command) {
  let stdout;
  try {
    stdout = execFileSync('/bin/sh', ['-c', command], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    throw new Error('team_api_exit:' + error.status + ':' + String(error.stdout ?? '').trim() + ':' + String(error.stderr ?? '').trim());
  }
  const envelope = JSON.parse(stdout.trim().split('\n').at(-1));
  if (envelope.ok !== true || envelope.data?.ok !== true) throw new Error('team_api_rejected:' + stdout.trim());
  return envelope.data;
}

function commandAt(lines, index) {
  const first = lines[index].trim();
  if (!first.endsWith("<<'OMC_TEXT'")) return first;
  const end = lines.indexOf('OMC_TEXT', index + 1);
  if (end < 0) throw new Error('inbox_command_unterminated');
  return [first, ...lines.slice(index + 1, end + 1)].join('\n');
}

function inboxCommands(lines) {
  const commands = [];
  for (let index = 0; index < lines.length; index++) {
    if (!/\bteam api \S/.test(lines[index])) continue;
    const command = commandAt(lines, index);
    commands.push(command);
    index += command.split('\n').length - 1;
  }
  return commands;
}

function holdFile(inboxPath) {
  const key = createHash('sha256').update(expandStateRoot(inboxPath)).digest('hex').slice(0, 16);
  return join(holdDir, 'claim-' + key + '.json');
}

// The shell word of a value, for a command the agent runs.
function shellQuote(text) {
  return "'" + text.replaceAll("'", "'\\''") + "'";
}

// The JSON of the --input argument of a claim command, which holds it in single quotes.
function claimInput(claimCommand) {
  const match = /--input '([^']*)'/.exec(claimCommand);
  if (!match) throw new Error('inbox_claim_input_missing');
  return JSON.parse(match[1]);
}

// The first checkpoint of a claim, at sequence 1. A recovery needs a checkpoint of a task in progress, and the worker publishes one as its
// protocol says; the inbox names no checkpoint command, so the command is built from the claim and its answer.
function publishFirstCheckpoint(claimCommand, claimed) {
  const input = claimInput(claimCommand);
  const prefix = claimCommand.slice(0, claimCommand.indexOf('team api'));
  const checkpoint = {
    team_name: input.team_name,
    task_id: input.task_id,
    worker: input.worker,
    claim_token: claimed.claimToken,
    task_version: claimed.task.version,
    sequence: 1,
    resume_payload: { next_action: 'finish the task' },
  };
  runTeamApi(prefix + 'team api write-task-checkpoint --input ' + shellQuote(JSON.stringify(checkpoint)) + ' --json');
}

// The owner-adopted continuation of a recovery, when the inbox holds one: its task and the claim token the recovery gave that task.
function recoveryContinuation(text) {
  const section = text.split('## Recovery Continuation')[1];
  if (section === undefined) return undefined;
  const owned = /You own adopted task (\S+) at checkpoint sequence \d+\./.exec(section);
  const token = /"claim_token":"([^"]+)"/.exec(section);
  if (!owned || !token) throw new Error('recovery_continuation_unparseable');
  return { taskId: owned[1], claimToken: token[1] };
}

// The status the agent writes when it starts an adopted task. The leader reads it as the proof that the new agent started the task.
function writeStartedStatus(inboxPath, taskId) {
  const statusPath = join(dirname(expandStateRoot(inboxPath)), 'status.json');
  writeFileSync(statusPath, JSON.stringify({ state: 'working', current_task_id: taskId, launch_attempt_id: process.env.OMC_WORKER_LAUNCH_ATTEMPT_ID, updated_at: new Date().toISOString() }));
}

// Claims the task of the inbox and returns the command that completes it, or null when the inbox names no task. Under a hold the claim is
// kept in the hold folder, so an agent started again for the same copy uses that claim and does not claim a second time. A recovery
// continuation carries a new claim instead: the held command takes that token, and the agent starts the adopted task.
function claimTask(inboxPath) {
  const file = holdDir === undefined ? undefined : holdFile(inboxPath);
  const text = readFileSync(expandStateRoot(inboxPath), 'utf8');
  const continuation = recoveryContinuation(text);
  if (continuation !== undefined) {
    if (file === undefined || !existsSync(file)) throw new Error('recovery_continuation_without_hold');
    const held = JSON.parse(readFileSync(file, 'utf8'));
    const command = held.completeCommand.replaceAll(held.claimToken, continuation.claimToken);
    writeFileSync(file, JSON.stringify({ claimToken: continuation.claimToken, completeCommand: command }));
    writeStartedStatus(inboxPath, continuation.taskId);
    return command;
  }
  if (file !== undefined && existsSync(file)) return JSON.parse(readFileSync(file, 'utf8')).completeCommand;
  const lines = text.split('\n');
  const commands = inboxCommands(lines);
  const claimCommand = commands.find((command) => /\bteam api claim-task\b/.test(command));
  const completeCommand = commands.find((command) => /\bteam api transition-task-status\b/.test(command) && command.includes('"to":"completed"'));
  if (!claimCommand || !completeCommand) {
    // A worker whose task is already finished gets only this note after a recovery, and it does nothing more.
    if (lines.some((line) => line.trim().startsWith('Recovery completed for this idle worker.'))) return null;
    throw new Error('inbox_lifecycle_commands_missing');
  }
  const claimed = runTeamApi(claimCommand);
  publishFirstCheckpoint(claimCommand, claimed);
  const command = completeCommand.replace('<claim_token>', claimed.claimToken);
  if (file !== undefined) writeFileSync(file, JSON.stringify({ claimToken: claimed.claimToken, completeCommand: command }));
  return command;
}

let taskDone = false;
// The completion of a held task, until the release.
let held;

const input = createInterface({ input: process.stdin });
input.on('line', (text) => {
  const match = /Read (\S+\/inbox\.md), execute now/.exec(text);
  if (!match || taskDone || held !== undefined) return;
  try {
    const command = claimTask(match[1]);
    if (command !== null && holdDir !== undefined) {
      held = command;
      return;
    }
    if (command !== null) runTeamApi(command);
  } catch (error) {
    fail(error.message);
  }
  taskDone = true;
  process.stdout.write('\ntask completed\n' + IDLE_PROMPT);
});
// The pane closed: the agent ends with its terminal.
input.on('close', () => process.exit(129));

function acknowledgeShutdown() {
  if (!taskDone) return;
  // The inbox of this worker, under the team state root the agent was started with.
  const worker = process.env.OMC_TEAM_WORKER.split('/')[1];
  const inbox = readFileSync(join(process.env.OMC_TEAM_STATE_ROOT, 'workers', worker, 'inbox.md'), 'utf8');
  const target = /^Write your ack to: (\S+)$/m.exec(inbox);
  if (!/^# Shutdown Request/m.test(inbox) || !target) return;
  writeFileSync(expandStateRoot(target[1]), JSON.stringify({ status: 'accept', reason: 'ok', updated_at: new Date().toISOString() }));
  process.exit(0);
}
setInterval(() => {
  try {
    acknowledgeShutdown();
  } catch {
    // The inbox is being written, or the ack folder is not reachable from here: the next tick tries again.
  }
}, 100);

const launchLog = option('--launch-log');
if (launchLog !== undefined) appendFileSync(launchLog, (process.env.OMC_WORKER_LAUNCH_ATTEMPT_ID ?? '') + '\n');

const commandsDir = option('--commands');
if (commandsDir !== undefined) {
  setInterval(() => {
    const names = readdirSync(commandsDir).filter((name) => /^cmd-\d+\.sh$/.test(name)).sort();
    for (const name of names) {
      const file = join(commandsDir, name);
      if (existsSync(file + '.done')) continue;
      const run = spawnSync('/bin/sh', [file], { encoding: 'utf8' });
      writeFileSync(file + '.out', (run.stdout ?? '') + (run.stderr ?? ''));
      writeFileSync(file + '.done', String(run.status ?? 1) + '\n');
    }
  }, 200);
}

if (holdDir !== undefined) {
  setInterval(() => {
    if (held === undefined || !existsSync(join(holdDir, 'release'))) return;
    const command = held;
    held = undefined;
    try {
      runTeamApi(command);
    } catch (error) {
      fail(error.message);
    }
    taskDone = true;
    process.stdout.write('\ntask completed\n' + IDLE_PROMPT);
  }, 100);
}

process.stdout.write(IDLE_PROMPT);
`;

interface Fixture {
  root: string;
  leaderRepo: string;
  leaderHome: string;
  leaderUser: string;
  leaderBin: string;
  /** The private tmux directory of the leader: its team server lives here, and no other server of the test does. */
  leaderTmux: string;
  sshBin: string;
  hostRepo: string;
  hostHome: string;
  hostUser: string;
  hostBin: string;
  hostCommands: string;
  hostTmux: string;
  /** While this file exists, the fake ssh refuses connections, as a host that cannot be reached does. */
  linkDown: string;
  /** The folder of the held task: the claim of each task a host agent holds, and the release file that ends the hold. */
  hold: string;
}

interface Proc {
  pid: number;
  ppid: number;
  args: string;
}

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

type WireEvent = Record<string, unknown>;

let fixture: Fixture | undefined;
let team = '';
let workerId = '';
let taskId = '';
let commandCount = 0;
/** The first stage that failed. Every later stage fails at once with its name, instead of waiting for a condition that can no longer hold. */
let failedStage: string | undefined;
/** The latest screen of every pane on the leader's tmux servers, by socket and pane. A panel that closes keeps its last screen here. */
const leaderScreens = new Map<string, string>();

function fx(): Fixture {
  if (fixture === undefined) throw new Error('the test fixture is not ready');
  return fixture;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_IDENTITY } });
}

function shellQuote(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

function line(request: Record<string, unknown>): string {
  return `${JSON.stringify(request)}\n`;
}

/** The NDJSON events of an output that holds only events. */
function eventsOf(out: Buffer): WireEvent[] {
  return out
    .toString('utf8')
    .split('\n')
    .filter((text) => text !== '')
    .map((text) => JSON.parse(text) as WireEvent);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls `check` until it holds, for up to WAIT_MS. The deadline only bounds the wait; the check decides the outcome. */
async function waitUntil(check: () => Promise<boolean>, limitMs = WAIT_MS): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error(`the condition did not hold within ${limitMs} ms`);
    await sleep(POLL_MS);
  }
}

function writeExecutable(path: string, text: string): void {
  writeFileSync(path, text, { mode: 0o755 });
}

/** Whether `path` lies inside `dir`, and is not `dir` itself. */
function isInside(path: string, dir: string): boolean {
  const rel = relative(dir, path);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

/** The environment of the host: its own OMC home, home and tmux socket directory, the fake agent first on the PATH. */
function hostEnvironment(f: Fixture): Record<string, string> {
  return {
    OMC_HOME: f.hostHome,
    HOME: f.hostUser,
    USERPROFILE: f.hostUser,
    TMUX_TMPDIR: f.hostTmux,
    PATH: [f.hostBin, process.env.PATH ?? ''].join(delimiter),
    ...GIT_IDENTITY,
  };
}

/**
 * The environment of the leader's `omc` commands: its own OMC home, home and tmux directory, the session of the caller, and the fake
 * ssh and agents first on the PATH. The extra variables name a window of the leader's tmux server when a test needs one. The panes of
 * the leader start their login shell from SHELL, so it names bash, the shell whose rc files the fixture writes.
 */
function leaderEnv(session: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const f = fx();
  const env: NodeJS.ProcessEnv = { ...process.env, ...GIT_IDENTITY };
  for (const name of Object.keys(env)) {
    if (isInheritedLeaderEnv(name)) delete env[name];
  }
  return {
    ...env,
    OMC_HOME: f.leaderHome,
    HOME: f.leaderUser,
    USERPROFILE: f.leaderUser,
    SHELL: '/bin/bash',
    TMUX_TMPDIR: f.leaderTmux,
    OMC_TEAM_MULTIPLEXER: 'tmux',
    CLAUDE_SESSION_ID: session,
    PATH: [f.leaderBin, f.sshBin, process.env.PATH ?? ''].join(delimiter),
    ...extra,
  };
}

/** The OMC CLI runs that have not ended yet: afterAll ends them before it removes the fixture. */
const omcChildren = new Set<ChildProcess>();

/** Runs the OMC CLI of the leader in the leader's repository, as the user would in a shell of that session. It is killed after STAGE_MS. */
async function runOmc(args: string[], session = LEADER_SESSION, extra: Record<string, string> = {}): Promise<Run> {
  const child = spawn(process.execPath, [OMC_CLI, ...args], {
    cwd: fx().leaderRepo,
    env: leaderEnv(session, extra),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  omcChildren.add(child);
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout.push(chunk);
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr.push(chunk);
  });
  const timer = setTimeout(() => {
    child.kill('SIGKILL');
  }, STAGE_MS);
  try {
    const [code] = (await once(child, 'close')) as [number | null];
    return { code: code ?? -1, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') };
  } finally {
    clearTimeout(timer);
    omcChildren.delete(child);
  }
}

/**
 * Runs the OMC CLI of the leader as `runOmc` does, but without blocking the test: the screens of the leader's panes are read every second
 * meanwhile, so the screen of a panel that closes before the error is reported is still there.
 */
async function runOmcWatched(args: string[]): Promise<Run> {
  const child = spawn(process.execPath, [OMC_CLI, ...args], {
    cwd: fx().leaderRepo,
    env: leaderEnv(LEADER_SESSION),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  omcChildren.add(child);
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  child.stdout?.on('data', (chunk: Buffer) => {
    out.push(chunk);
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    err.push(chunk);
  });
  const watch = setInterval(() => {
    try {
      captureLeaderScreens();
    } catch {
      // The screens are read again on the next tick.
    }
  }, SCREEN_POLL_MS);
  const limit = setTimeout(() => {
    child.kill('SIGKILL');
  }, STAGE_MS);
  try {
    const [code] = (await once(child, 'close')) as [number | null];
    return { code: code ?? -1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') };
  } finally {
    clearInterval(watch);
    clearTimeout(limit);
    omcChildren.delete(child);
  }
}

/** A team API call of the leader; its JSON envelope is returned. The envelope's `ok` and `data` are the answer. */
async function teamApi(operation: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const run = await runOmc(['team', 'api', operation, '--input', JSON.stringify(input), '--json']);
  expect(run.code, run.stderr + run.stdout).toBe(0);
  return JSON.parse(run.stdout) as Record<string, unknown>;
}

function processes(): Proc[] {
  const listing = execFileSync('ps', ['-ww', '-eo', 'pid=,ppid=,args='], { encoding: 'utf8' });
  const found: Proc[] = [];
  for (const text of listing.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(text);
    if (match) found.push({ pid: Number(match[1]), ppid: Number(match[2]), args: match[3] ?? '' });
  }
  return found;
}

function childrenOf(parents: Proc[]): Proc[] {
  const pids = new Set(parents.map((proc) => proc.pid));
  return processes().filter((proc) => pids.has(proc.ppid));
}

/** Ends every process under the fixture and waits until none is left: a process that still writes makes the removal fail. */
async function endFixtureProcesses(root: string): Promise<void> {
  const underRoot = (): number[] => processes().filter((proc) => proc.args.includes(root)).map((proc) => proc.pid);
  const deadline = Date.now() + PROCESS_END_MS;
  try {
    let pids = underRoot();
    while (pids.length > 0 && Date.now() < deadline) {
      signalAll(pids);
      await sleep(POLL_MS);
      pids = underRoot();
    }
  } catch {
    // No process listing: the fixture is removed below in any case.
  }
}

/** The file where the shutdown stage's background send writes the pid of its process, so that the cleanup can end it. */
function backgroundSendPidFile(): string {
  return join(fx().root, 'background-send.pid');
}

/**
 * Ends the send the shutdown stage left running on the host. Its command line names no path of the fixture, so the fixture's processes do not
 * find it: the pid it wrote is ended, when that pid still runs the send.
 */
function endBackgroundSend(): void {
  const pid = Number(readTextIfPresent(backgroundSendPidFile())?.trim());
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  try {
    if (processes().some((proc) => proc.pid === pid && proc.args.includes('send-message'))) process.kill(pid, 'SIGKILL');
  } catch {
    // The process has already ended, or the process listing is not available: the fixture removal reports what is left.
  }
}

function signalAll(pids: number[]): void {
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // The process has already ended.
    }
  }
}

/** The panel of the remote worker on the leader: the node process of `omc team remote-attach`, the bridge to the host. */
function bridgeProcesses(): Proc[] {
  return processes().filter(
    (proc) => proc.args.startsWith(process.execPath) && proc.args.includes('team remote-attach --spec') && proc.args.includes(fx().root),
  );
}

/** The host agents of the worker: the fake agent the host runs with the command folder of this worker. */
function hostAgents(): Proc[] {
  const f = fx();
  return processes().filter((proc) => proc.args.includes(join(f.root, 'fake-agent.mjs')) && proc.args.includes(f.hostCommands));
}

/** The launch attempt of every agent the host has started, one per line, oldest first. */
function agentLaunches(): string[] {
  const log = join(fx().root, 'host-agent.log');
  return existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter((text) => text !== '') : [];
}

/** What the fake agents failed with, one line per failure: an agent that cannot finish its task says why here. */
function agentErrors(): string[] {
  const log = join(fx().root, 'agent-errors.log');
  return existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter((text) => text !== '') : [];
}

/** The files under `dir`; a folder that disappears while it is read contributes nothing. */
function filesUnder(dir: string): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...filesUnder(path));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

/** The text of a file, or undefined when it is gone: an atomic write may remove its temporary file while it is read. */
function readTextIfPresent(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

/** Whether the leader keeps `text` anywhere in its OMC state: the mailbox of the team, or the history a shutdown writes. */
function leaderHas(text: string): boolean {
  return filesUnder(join(fx().leaderRepo, '.omc')).some((file) => readTextIfPresent(file)?.includes(text) === true);
}

/** The names in a directory, sorted; a directory that does not exist has none. */
function namesIn(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

/** The sockets under a directory, at any depth: the tmux servers of the leader live as sockets in its tmux directory. */
function socketsUnder(dir: string): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  return entries.flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isSocket()) return [path];
    return entry.isDirectory() ? socketsUnder(path) : [];
  });
}

function tmuxOn(socket: string, args: string[]) {
  return spawnSync('tmux', ['-S', socket, ...args], { encoding: 'utf8', env: leaderEnv(LEADER_SESSION), timeout: 5_000 });
}

/** Reads the screen of every pane on the leader's tmux servers into `leaderScreens`. A pane that cannot be read keeps its last screen. */
function captureLeaderScreens(): void {
  const tmuxDir = fx().leaderTmux;
  for (const socket of socketsUnder(tmuxDir)) {
    const listing = tmuxOn(socket, ['list-panes', '-a', '-F', '#{pane_id}']);
    if (listing.status !== 0) continue;
    for (const pane of listing.stdout.split('\n').filter((id) => id !== '')) {
      const screen = tmuxOn(socket, ['capture-pane', '-p', '-S', '-200', '-t', pane]);
      if (screen.status === 0) leaderScreens.set(`${relative(tmuxDir, socket)} ${pane}`, screen.stdout);
    }
  }
}

/** Keeps the shape of a JSON value and removes the values of the keys that are secret or environment. */
function redactValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactValue);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, SECRET_KEY.test(key) ? '<redacted>' : redactValue(item)]),
  );
}

/** Text without secrets or environment: JSON loses the values of secret keys, and any other text loses its secret and environment lines. */
function redact(text: string): string {
  let shown = text;
  try {
    shown = JSON.stringify(redactValue(JSON.parse(text) as unknown), null, 2);
  } catch {
    // Not JSON: the text is scanned as it is.
  }
  return shown
    .replace(/^([A-Z][A-Z0-9_]*)=.*$/gm, '$1=<omitted>')
    .replace(/(token|secret|passw(?:or)?d|authorization|api[_-]?key)(['"]?\s*[=:]\s*['"]?)[^\s'",}]+/gi, '$1$2<redacted>');
}

/** The last `chars` characters of a text, marked when the start is cut. */
function tail(text: string, chars: number): string {
  return text.length > chars ? `...${text.slice(-chars)}` : text;
}

/** The redacted end of a screen, with each line cut short. */
function clipScreen(screen: string): string {
  return redact(screen)
    .split('\n')
    .slice(-REPORT_SCREEN_LINES)
    .map((text) => text.slice(0, REPORT_LINE_CHARS))
    .join('\n');
}

/** The redacted end of a file, or MISSING when it does not exist. */
function fileText(file: string): string {
  const text = readTextIfPresent(file);
  return text === undefined ? 'MISSING' : tail(redact(text), REPORT_FILE_CHARS);
}

/** The screen of every pane of the host's tmux server, the one the host agent runs in. */
function hostScreens(): string {
  const env = hostEnvironment(fx());
  const tmux = (args: string[]) => spawnSync('tmux', ['-L', HOST_TMUX_SOCKET, ...args], { encoding: 'utf8', env, timeout: 5_000 });
  const listing = tmux(['list-panes', '-a', '-F', '#{pane_id}']);
  if (listing.status !== 0) return 'no host tmux server';
  return (
    listing.stdout
      .split('\n')
      .filter((pane) => pane !== '')
      .map((pane) => `${pane}:\n${clipScreen(tmux(['capture-pane', '-p', '-S', '-200', '-t', pane]).stdout)}`)
      .join('\n') || 'none'
  );
}

/** The remote worker id the leader's remote.json names; empty when the file is missing. */
function workerIdInSpec(dir: string): string {
  const text = readTextIfPresent(join(dir, 'remote.json'));
  if (text === undefined) return '';
  try {
    const id = (JSON.parse(text) as { worker_id?: unknown } | null)?.worker_id;
    return typeof id === 'string' ? id : '';
  } catch {
    return '';
  }
}

/** One part of the failure report. A part that cannot be read names its error, and the report goes on. */
function part(title: string, text: () => string): string {
  try {
    return `## ${title}\n${text()}`;
  } catch (error) {
    return `## ${title}\nunreadable: ${(error as NodeJS.ErrnoException).code ?? 'error'}`;
  }
}

/**
 * What names the cause of a failed stage, read before the cleanup removes it: the remote worker's files and launch attempts on the leader,
 * the panels on the leader's tmux servers, the worker's files on the host, and the logs and processes of the fixture. Environment and
 * tokens are never printed, and each part is cut short.
 */
function failureReport(): string {
  const report = failureReportParts();
  return report.length > REPORT_MAX_CHARS ? `${report.slice(0, REPORT_MAX_CHARS)}\n...the report is cut at ${REPORT_MAX_CHARS} characters` : report;
}

function failureReportParts(): string {
  const f = fx();
  const teamName = team !== '' ? team : (namesIn(join(f.leaderRepo, '.omc', 'state', 'team'))[0] ?? '');
  const leaderDir = teamName === '' ? '' : absPath(f.leaderRepo, TeamPaths.workerDir(teamName, REMOTE));
  const hostId = workerId !== '' ? workerId : leaderDir === '' ? '' : workerIdInSpec(leaderDir);
  const hostDir = hostId === '' ? '' : join(f.hostHome, 'remote-workers', hostId);
  return [
    `## failed stage\n${failedStage ?? 'none'}`,
    part('leader: remote.json, remote-link.json, remote.log', () => {
      if (leaderDir === '') return 'no team directory';
      return ['remote.json', 'remote-link.json', 'remote.log'].map((name) => `${name}:\n${fileText(join(leaderDir, name))}`).join('\n');
    }),
    part('leader: launch attempts', () => {
      if (leaderDir === '') return 'no team directory';
      const dir = join(leaderDir, 'launch-attempts');
      const files = filesUnder(dir).sort();
      // A start record holds the environment the agent was started with, so only the current attempt and the exit record are read.
      const shown = files.filter((file) => ['current.json', 'provider-started.json.terminal'].includes(basename(file)));
      const names = files.slice(0, REPORT_LIST_MAX).map((file) => relative(dir, file));
      return [`files: ${names.join(', ') || 'MISSING'}`, ...shown.map((file) => `${relative(dir, file)}:\n${fileText(file)}`)].join('\n');
    }),
    part('leader panels: the latest screen of each pane', () => {
      captureLeaderScreens();
      return [...leaderScreens.entries()].map(([key, screen]) => `${key}:\n${clipScreen(screen)}`).join('\n') || 'none';
    }),
    part('host: run.json, exit.json, outbox and replies', () => {
      if (hostDir === '') return 'no worker id';
      return [
        `run.json:\n${fileText(join(hostDir, 'run.json'))}`,
        `exit.json:\n${fileText(join(hostDir, 'exit.json'))}`,
        `outbox: ${namesIn(join(hostDir, 'outbox')).slice(0, REPORT_LIST_MAX).join(', ') || 'none'}`,
        `replies: ${namesIn(join(hostDir, 'replies')).slice(0, REPORT_LIST_MAX).join(', ') || 'none'}`,
      ].join('\n');
    }),
    part('host: panes of the host tmux server', () => hostScreens()),
    part('fixture: agent logs', () =>
      ['agent-errors.log', 'host-agent.log'].map((name) => `${name}:\n${fileText(join(f.root, name))}`).join('\n'),
    ),
    part('fixture: processes', () =>
      processes()
        .filter((proc) => proc.args.includes(f.root))
        .slice(0, REPORT_LIST_MAX)
        .map((proc) => `${proc.pid} ${proc.ppid} ${redact(proc.args).slice(0, REPORT_LINE_CHARS)}`)
        .join('\n') || 'none',
    ),
  ].join('\n\n');
}

/** Runs the host's runner once for the grant, with `input` on stdin, and returns what it wrote to stdout. */
async function serve(input: string): Promise<{ out: Buffer; code: number | null }> {
  const child = spawn(process.execPath, [REMOTE_SERVE, '--grant', GRANT], {
    env: hostEnvironment(fx()),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const chunks: Buffer[] = [];
  child.stdout?.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
  });
  child.stdin?.on('error', () => {});
  child.stdin?.end(input);
  const [code] = (await once(child, 'close')) as [number | null];
  return { out: Buffer.concat(chunks), code };
}

function hostWorkerDir(): string {
  return join(fx().hostHome, 'remote-workers', workerId);
}

function hostWorktree(): string {
  return join(hostWorkerDir(), 'worktree');
}

function hostHead(): string {
  return git(hostWorktree(), ['rev-parse', 'HEAD']).trim();
}

/** The state of the remote worker as the host reports it. */
async function hostState(): Promise<WireEvent> {
  const { out } = await serve(line({ op: 'worker_state', worker_id: workerId }));
  const event = eventsOf(out)[0];
  if (event?.event !== 'state') throw new Error(`the host did not report the worker state: ${out.toString('utf8')}`);
  return event;
}

/**
 * Queues a shell command for the host agent, which runs it in its own environment and cwd once it is idle. Returns the id to wait for.
 */
function runOnHost(script: string): string {
  commandCount += 1;
  const id = String(commandCount).padStart(3, '0');
  writeFileSync(join(fx().hostCommands, `cmd-${id}.sh`), `${script}\n`);
  return id;
}

/** Waits until the host agent has run the command, and fails with its output when the command did not succeed. */
async function hostCommandDone(id: string, limitMs = WAIT_MS): Promise<void> {
  const base = join(fx().hostCommands, `cmd-${id}.sh`);
  await waitUntil(async () => existsSync(`${base}.done`), limitMs);
  const output = readFileSync(`${base}.out`, 'utf8');
  expect(readFileSync(`${base}.done`, 'utf8').trim(), output).toBe('0');
}

function commitOnHost(name: string): string {
  return runOnHost(`cd ${shellQuote(hostWorktree())} && echo ${name} > ${name}.txt && git add -- ${name}.txt && git commit -q -m ${shellQuote(`Remote ${name}`)}`);
}

/** The command the host agent runs to send `body` to the leader: the team API of the host, called as an agent calls it. */
function sendCommand(body: string): string {
  const input = { team_name: team, from_worker: REMOTE, to_worker: 'leader-fixed', body };
  return `omc team api send-message --input ${shellQuote(JSON.stringify(input))} --json`;
}

/** Whether an outbox entry of the host holds `text`: the entry is there from the start of the send, until the leader answers it. */
function hostOutboxHas(text: string): boolean {
  const outbox = join(hostWorkerDir(), 'outbox');
  return namesIn(outbox).some((name) => readTextIfPresent(join(outbox, name))?.includes(text) === true);
}

/** The state root of the worker on the host: the team files its agent keeps there. */
function hostStateRoot(): string {
  return join(hostWorkerDir(), OmcPaths.STATE, 'team', team);
}

/** The state root of the team on the leader. */
function leaderStateRoot(): string {
  return teamStateRoot(fx().leaderRepo, team);
}

/** The operations of the host's outbox entries: each one waits for the leader's answer. */
function hostOutboxOps(): string[] {
  const outbox = join(hostWorkerDir(), 'outbox');
  // An outbox entry is a .json file; the temporary file of an atomic write has a dot in front of its name.
  return namesIn(outbox).filter((name) => name.endsWith('.json') && !name.startsWith('.')).flatMap((name) => {
    const text = readTextIfPresent(join(outbox, name));
    const entry = text === undefined ? undefined : (JSON.parse(text) as { op?: unknown } | null);
    const op = entry?.op;
    return typeof op === 'string' ? [op] : [];
  });
}

/** The messages of every mailbox file under a team state root, each as the file holds it. */
function mailboxMessages(stateRoot: string): Record<string, unknown>[] {
  return filesUnder(join(stateRoot, 'mailbox'))
    .filter((file) => file.endsWith('.json'))
    .flatMap((file) => {
      const text = readTextIfPresent(file);
      const messages = text === undefined ? undefined : (JSON.parse(text) as { messages?: unknown } | null)?.messages;
      return Array.isArray(messages) ? (messages as Record<string, unknown>[]) : [];
    });
}

/** The messages with this body under a team state root: each message is stored once, so each body counts once. */
function messagesWithBody(stateRoot: string, body: string): Record<string, unknown>[] {
  return mailboxMessages(stateRoot).filter((message) => message.body === body);
}

/** The claim files of the hold folder: one per task that a host agent holds. */
function claimFiles(): string[] {
  return namesIn(fx().hold).filter((name) => name.startsWith('claim-'));
}

/** The claim tokens of the hold. The remote.log must never name one. */
function claimTokens(): string[] {
  return claimFiles().flatMap((name) => {
    const text = readTextIfPresent(join(fx().hold, name));
    const claim = text === undefined ? undefined : (JSON.parse(text) as { claimToken?: unknown } | null);
    const token = claim?.claimToken;
    return typeof token === 'string' ? [token] : [];
  });
}

/** Whether the lines that start with `prefixes`, in that order, appear in `lines`. Other lines may stand between them. */
function inOrder(lines: string[], prefixes: string[]): boolean {
  let next = 0;
  for (const text of lines) {
    if (next < prefixes.length && text.startsWith(prefixes[next] ?? '')) next += 1;
  }
  return next === prefixes.length;
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Starts the team of the suite from the leader's session, and keeps its name, its remote worker and its tmux socket for the stages after it. */
async function startTeamRun(): Promise<void> {
  const started = await runOmcWatched(['team', '1:claude,1:codex@build', TASK]);
  expect(started.code, started.stderr + started.stdout).toBe(0);
  const name = /^Team started: (\S+)/m.exec(started.stdout)?.[1];
  expect(name, started.stdout).toBeDefined();
  team = name ?? '';

  const config = await readTeamConfig(team, fx().leaderRepo);
  const remote = config?.workers.find((worker) => worker.name === REMOTE)?.remote;
  expect(remote).toMatchObject({ host: HOST, workspace: fx().hostRepo });
  expect(config?.workers.find((worker) => worker.name === LOCAL)?.remote).toBeUndefined();
  workerId = remote?.worker_id ?? '';
}

/** Sends a message from the host and waits until the host agent has run the send, which answers after its own reply wait. */
async function messageFromHost(body: string): Promise<void> {
  await hostCommandDone(runOnHost(sendCommand(body)), MESSAGE_MS);
}

/** The head of the worker branch on the leader, or an empty string while the branch does not exist. */
function leaderBranchHead(): string {
  const result = spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/omc-team/${team}/${REMOTE}`], {
    cwd: fx().leaderRepo,
    encoding: 'utf8',
    env: { ...process.env, ...GIT_IDENTITY },
  });
  return result.status === 0 ? result.stdout.trim() : '';
}

async function leaderLink() {
  return readRemoteLink(team, REMOTE, fx().leaderRepo);
}

async function taskNow(): Promise<TeamTask | undefined> {
  return (await teamListTasks(team, fx().leaderRepo)).find((task) => task.id === taskId);
}

function workerDirOnLeader(): string {
  return absPath(fx().leaderRepo, TeamPaths.workerDir(team, REMOTE));
}

/** The inbox the leader wrote for the remote worker, or null when there is none. */
function readInbox(): string | null {
  const file = join(workerDirOnLeader(), 'inbox.md');
  return existsSync(file) ? readFileSync(file, 'utf8') : null;
}

/** The launch attempt of the remote worker in the team config: the number of its current start. */
async function remoteLaunchAttempt(): Promise<string | undefined> {
  return (await readTeamConfig(team, fx().leaderRepo))?.workers.find((worker) => worker.name === REMOTE)?.launch_attempt_id;
}

/** Asks the leader to recover the remote worker, and returns the envelope of the answer. */
async function recoverWorker(): Promise<Record<string, unknown>> {
  return teamApi('recover-worker', { team_name: team, worker: REMOTE });
}

/**
 * A window on the leader's own tmux server, opened the way a user opens one: returns its pane id, and the TMUX and TMUX_PANE that a
 * shell in that window has.
 */
async function takeoverWindow(): Promise<{ pane: string; env: Record<string, string> }> {
  const config = await readTeamConfig(team, fx().leaderRepo);
  const identity = config?.tmux_server_identity;
  if (config === null || config === undefined || identity === undefined) throw new Error('the team has no tmux server identity');
  const tmux = (args: string[]): string =>
    execFileSync('tmux', ['-S', identity.socket_path, ...args], { encoding: 'utf8', env: leaderEnv(LEADER_SESSION) }).trim();
  const [sessionName = config.tmux_session] = config.tmux_session.split(':');
  const pane = tmux(['new-window', '-d', '-P', '-F', '#{pane_id}', '-t', sessionName]);
  const sessionId = tmux(['display-message', '-p', '-t', pane, '#{session_id}']);
  return {
    pane,
    env: {
      TMUX: `${identity.socket_path},${identity.server_pid},${sessionId.replace(/^\$/, '')}`,
      TMUX_PANE: pane,
    },
  };
}

/** Whether a leader must not inherit the variable: a name of INHERITED_LEADER_ENV, or any HERDR_* of the multiplexer that runs the suite. */
function isInheritedLeaderEnv(name: string): boolean {
  return INHERITED_LEADER_ENV.includes(name) || name.startsWith('HERDR_');
}

/** Whether `path` is a socket tmux gives a private team server: an `o-*.sock` in the folder tmux uses for them. */
function isPrivateTmuxSocket(path: string): boolean {
  return dirname(path) === privateTmuxSocketDirectory() && /^o-.*\.sock$/.test(basename(path));
}

/** The teams in the leader's state, by their folders, so a team whose start failed before it read its name is found too. */
function teamNamesInState(repo: string): string[] {
  try {
    return readdirSync(join(repo, '.omc', 'state', 'team'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

/** The newest modification time of the team sources the build compiles; the tests beside them are not part of the build. */
function newestTeamSourceMtime(): number {
  let newest = 0;
  for (const file of filesUnder(join(REPO_ROOT, 'src', 'team'))) {
    if (!file.includes(`${sep}__tests__${sep}`)) newest = Math.max(newest, statSync(file).mtimeMs);
  }
  return newest;
}

function makeFixture(): Fixture {
  const cache = join(REPO_ROOT, 'node_modules', '.cache');
  mkdirSync(cache, { recursive: true });
  const root = realpathSync.native(mkdtempSync(join(cache, 'omc-remote-team-e2e-')));

  const leaderRepo = join(root, 'leader');
  mkdirSync(leaderRepo);
  git(leaderRepo, ['init', '-q']);
  writeFileSync(join(leaderRepo, '.gitignore'), '.omc/\n');
  writeFileSync(join(leaderRepo, 'README.md'), 'base\n');
  git(leaderRepo, ['add', '.gitignore', 'README.md']);
  git(leaderRepo, ['commit', '-q', '-m', 'base']);
  // The host works on its own clone of the project, which holds the leader's base commit.
  const hostRepo = join(root, 'host-repo');
  git(root, ['clone', '-q', leaderRepo, hostRepo]);

  const f: Fixture = {
    root,
    leaderRepo,
    leaderHome: join(root, 'leader-home'),
    leaderUser: join(root, 'leader-user'),
    leaderBin: join(root, 'leader-bin'),
    leaderTmux: realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-tmux-'))),
    sshBin: join(root, 'ssh-bin'),
    hostRepo,
    hostHome: join(root, 'host-home'),
    hostUser: join(root, 'host-user'),
    hostBin: join(root, 'host-bin'),
    hostCommands: join(root, 'host-commands'),
    hostTmux: realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-tmux-'))),
    linkDown: join(root, 'link-down'),
    hold: join(root, 'hold'),
  };
  for (const dir of [f.leaderHome, f.leaderUser, f.leaderBin, f.sshBin, f.hostHome, f.hostUser, f.hostBin, f.hostCommands, f.hold]) {
    mkdirSync(dir, { recursive: true });
  }
  // A login shell sets PATH from its profile (Debian /etc/profile, macOS path_helper), and the worker start sources the rc file
  // after that. Both files put the fake ssh and the fake agents first again: the panel spawns ssh from its own PATH, and the
  // agents run omc from theirs.
  const pathLine = `export PATH=${shellQuote([f.leaderBin, f.sshBin].join(delimiter))}:"$PATH"\n`;
  for (const rcFile of ['.profile', '.bashrc']) writeFileSync(join(f.leaderUser, rcFile), pathLine);

  // The leader's registry names the host; its root is the host's clone, which the host trusts.
  writeFileSync(join(f.leaderHome, 'ssh-hosts.json'), JSON.stringify([{ name: HOST, host: 'build.invalid', root: hostRepo }]));
  writeFileSync(join(f.hostHome, 'remote-workspaces.json'), JSON.stringify([hostRepo]));
  writeFileSync(join(f.hostHome, 'remote-ceiling.json'), JSON.stringify({ permission_mode: 'bypassPermissions' }));
  writeFileSync(join(f.hostHome, 'remote-grants.json'), JSON.stringify({ [GRANT]: { ops: ['task', 'worker'] } }));

  writeFileSync(join(root, 'fake-agent.mjs'), FAKE_AGENT_SOURCE);
  writeExecutable(join(f.leaderBin, 'claude'), agentScript(f, 'fake claude', []));
  writeExecutable(join(f.leaderBin, 'omc'), omcScript());
  writeExecutable(join(f.hostBin, 'codex'), agentScript(f, 'fake codex', ['--commands', f.hostCommands, '--launch-log', join(root, 'host-agent.log'), '--hold', f.hold]));
  writeExecutable(join(f.hostBin, 'omc'), omcScript());
  writeExecutable(join(f.sshBin, 'ssh'), fakeSshScript(f));
  return f;
}

/** The agent a pane starts: the fake agent under node with the options it is given. `--version` answers as the real CLI does. */
function agentScript(f: Fixture, label: string, options: string[]): string {
  return [
    '#!/bin/sh',
    `case "$1" in --version) echo ${shellQuote(label)}; exit 0 ;; esac`,
    `exec ${shellQuote(process.execPath)} ${shellQuote(join(f.root, 'fake-agent.mjs'))} ${['--error-log', join(f.root, 'agent-errors.log'), ...options].map(shellQuote).join(' ')} "$@"`,
    '',
  ].join('\n');
}

/** The `omc` on the PATH of a pane or a host: the OMC CLI the leader runs, so the commands an agent is told to run reach the same code. */
function omcScript(): string {
  return ['#!/bin/sh', `exec ${shellQuote(process.execPath)} ${shellQuote(OMC_CLI)} "$@"`, ''].join('\n');
}

/**
 * The fake ssh of the leader: the options and the target are dropped; the remote command of the client, if it has one, becomes
 * SSH_ORIGINAL_COMMAND, as sshd sets it; then the host's runner runs in the host's environment, as the forced command does. The leader's
 * own tmux and session variables are removed first, so the host never sees the leader's pane or server.
 */
function fakeSshScript(f: Fixture): string {
  const exported = Object.entries(hostEnvironment(f)).map(([name, value]) => `export ${name}=${shellQuote(value)}`);
  return [
    '#!/bin/sh',
    `if [ -e ${shellQuote(f.linkDown)} ]; then`,
    "  echo 'ssh: connect to host build.invalid port 22: Connection refused' >&2",
    '  exit 255',
    'fi',
    'while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done',
    '[ "$#" -gt 0 ] && shift',
    '[ "$#" -gt 0 ] && shift',
    `unset ${INHERITED_LEADER_ENV.join(' ')}`,
    'if [ "$#" -gt 0 ]; then SSH_ORIGINAL_COMMAND="$*"; export SSH_ORIGINAL_COMMAND; fi',
    ...exported,
    `exec ${shellQuote(process.execPath)} ${shellQuote(REMOTE_SERVE)} --grant ${GRANT}`,
    '',
  ].join('\n');
}

describe.skipIf(!TMUX_AGENT)('remote team end to end', () => {
  beforeAll(() => {
    // The three built files the suite loads must be newer than the sources of src/team: an older build would test the old code.
    const sources = newestTeamSourceMtime();
    for (const built of [OMC_CLI, BUILT_HOST_RUN, RUNTIME_CLI]) {
      if (!existsSync(built) || statSync(built).mtimeMs < sources) {
        throw new Error(`${relative(REPO_ROOT, built)} is missing or older than src/team: run npm run build first`);
      }
    }
    if (!existsSync(REMOTE_SERVE)) throw new Error('scripts/remote-serve.mjs is missing from the repository');
    fixture = makeFixture();
  });

  beforeEach(() => {
    if (failedStage !== undefined) throw new Error(`an earlier stage failed, so this one does not run: ${failedStage}`);
  });

  afterEach(({ task }) => {
    if (task.result?.state === 'fail') failedStage ??= task.name;
  });

  afterAll(async () => {
    // Ends what the stages started, whether they passed or not: the OMC CLI runs first, then the leader's tmux server, the host's, and
    // every process under the fixture.
    for (const child of omcChildren) child.kill('SIGKILL');
    const f = fixture;
    if (f === undefined) return;
    // A failed stage prints what names its cause, before the cleanup below removes it. A passing run prints nothing.
    if (failedStage !== undefined) {
      try {
        console.log(failureReport());
      } catch (error) {
        console.log(`the failure report could not be made: ${(error as Error).message}`);
      }
    }
    // The teams come from the leader's state, so a stage that failed before it read the team name still ends its team.
    for (const name of teamNamesInState(f.leaderRepo)) {
      const config = await readTeamConfig(name, f.leaderRepo).catch(() => null);
      // The recovery owner runs without the test's directory in its arguments, so it is stopped by the identity the config records.
      // The owner epoch records the plain start identity; this process is never signalled.
      const owner = config?.runtime_owner_epoch;
      if (owner && owner.pid !== process.pid && currentProcessStartIdentity(owner.pid) === owner.process_started_at) {
        try {
          process.kill(owner.pid, 'SIGKILL');
        } catch {
          // It has already ended.
        }
      }
      // Only the server of this team's config is ended, and only on a socket the test's team can have: a private tmux socket, or one
      // inside the leader's tmux directory. Any other socket, such as the user's own server, is not touched.
      const socket = config?.tmux_server_identity?.socket_path;
      if (socket !== undefined && (isPrivateTmuxSocket(socket) || isInside(socket, f.leaderTmux))) {
        spawnSync('tmux', ['-S', socket, 'kill-server'], { env: leaderEnv(LEADER_SESSION), stdio: 'ignore' });
        rmSync(socket, { force: true });
      }
    }
    spawnSync('tmux', ['-L', HOST_TMUX_SOCKET, 'kill-server'], { env: hostEnvironment(f), stdio: 'ignore' });
    endBackgroundSend();
    await endFixtureProcesses(f.root);
    // The root holds the push guard directories of the leader and the host, which are read-only: removeWithPushGuards makes every
    // directory under it writable before the removal. Each directory is removed even when an earlier removal fails.
    try {
      for (let attempt = 1; ; attempt += 1) {
        try {
          removeWithPushGuards(f.root);
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code ?? '';
          if (attempt >= REMOVE_ATTEMPTS || !['ENOTEMPTY', 'EBUSY', 'EPERM'].includes(code)) throw error;
          await sleep(REMOVE_RETRY_MS);
        }
      }
    } finally {
      try {
        rmSync(f.hostTmux, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } finally {
        rmSync(f.leaderTmux, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }
  }, 60_000);

  it('starts a team with a claude here and a codex on the host, and the host runs one agent', async () => {
    await startTeamRun();

    await waitUntil(async () => (await hostState()).alive === true);
    expect(hostAgents()).toHaveLength(1);
    await waitUntil(async () => (await leaderLink())?.state === 'connected');
  }, STAGE_MS);

  it('the host agent claims its task and holds it, commits and sends a message from the host, and the leader has the message', async () => {
    const task = (await teamListTasks(team, fx().leaderRepo)).find((entry) => entry.owner === REMOTE);
    expect(task, 'a task owned by the remote worker').toBeDefined();
    taskId = task?.id ?? '';

    // The local agent finishes its own task. The host agent claims its task and keeps it until the release of the stage that finishes it.
    await waitUntil(async () => agentErrors().length > 0 || (await taskNow())?.status === 'in_progress');
    expect(agentErrors(), 'every agent claims its task').toEqual([]);
    await waitUntil(async () => (await teamListTasks(team, fx().leaderRepo)).filter((entry) => entry.owner !== REMOTE).every((entry) => entry.status === 'completed'));
    // The host agent writes its claim file once the leader has answered the claim. The file is waited for before the link is cut.
    await waitUntil(async () => claimFiles().length === 1);
    expect(claimFiles()).toHaveLength(1);
    expect((await taskNow())?.status).toBe('in_progress');

    // A plain commit is brought to the leader by a task completion, a verdict or the end of the run. Here the sync is shown by the message;
    // the commits are compared with the leader's branch at the shutdown.
    await hostCommandDone(commitOnHost('first'));
    await messageFromHost(BODY_WORK);
    await waitUntil(async () => leaderHas(BODY_WORK));
    expect(hostAgents()).toHaveLength(1);
  }, STAGE_MS);

  it('keeps the host agent and its task running through a lost connection, and each message of the outage arrives once', async () => {
    const bridges = bridgeProcesses();
    expect(bridges).toHaveLength(1);

    writeFileSync(fx().linkDown, '');
    signalAll(childrenOf(bridges).map((proc) => proc.pid));
    await waitUntil(async () => (await leaderLink())?.state === 'reconnecting');
    expect(hostAgents()).toHaveLength(1);
    expect(bridgeProcesses().map((proc) => proc.pid)).toEqual(bridges.map((proc) => proc.pid));

    await hostCommandDone(commitOnHost('during-outage'));
    // The send waits for the leader's reply while the link is down. Its entry is in the host's outbox from the start, so the link is
    // restored once the entry is there, and the send ends when the leader answers it.
    const sent = runOnHost(sendCommand(BODY_OUTAGE));
    await waitUntil(async () => hostOutboxHas(BODY_OUTAGE));
    // The leader writes its message to the worker at once; the link carries it to the host once it is back.
    expect(await teamApi('send-message', { team_name: team, from_worker: 'leader-fixed', to_worker: REMOTE, body: BODY_LEADER })).toMatchObject({ ok: true });
    rmSync(fx().linkDown);
    await hostCommandDone(sent, MESSAGE_MS);
    await waitUntil(async () => (await leaderLink())?.state === 'connected');
    await waitUntil(async () => leaderHas(BODY_OUTAGE));
    await waitUntil(async () => messagesWithBody(hostStateRoot(), BODY_LEADER).length > 0);

    // Each message of the outage is in its mailbox once, on the side that receives it.
    expect(messagesWithBody(leaderStateRoot(), BODY_OUTAGE)).toHaveLength(1);
    expect(messagesWithBody(leaderStateRoot(), BODY_LEADER)).toHaveLength(1);
    expect(messagesWithBody(hostStateRoot(), BODY_LEADER)).toHaveLength(1);
    // The task stays with the worker, in progress, and its lease runs on past now.
    const task = await taskNow();
    expect(task?.owner).toBe(REMOTE);
    expect(task?.status).toBe('in_progress');
    expect(Date.parse(task?.claim?.leased_until ?? '')).toBeGreaterThan(Date.now());
    expect(hostAgents()).toHaveLength(1);
  }, STAGE_MS);

  it('reattaches a worker whose bridge was killed: one bridge, one agent, and a link with the new launch attempt', async () => {
    const inboxBefore = readInbox();
    const attemptBefore = await remoteLaunchAttempt();
    const launchesBefore = agentLaunches().length;

    const bridges = bridgeProcesses();
    expect(bridges).toHaveLength(1);
    signalAll([...bridges, ...childrenOf(bridges)].map((proc) => proc.pid));
    await waitUntil(async () => bridgeProcesses().length === 0);
    expect(hostAgents()).toHaveLength(1);

    expect(await recoverWorker()).toMatchObject({ ok: true, data: { result: { outcome: 'recovered' } } });
    const attempt = await remoteLaunchAttempt();
    expect(attempt, 'a launch attempt in the config').toBeDefined();
    expect(attempt).not.toBe(attemptBefore);
    await waitUntil(async () => {
      const link = await leaderLink();
      return link?.state === 'connected' && link.launch_attempt_id === attempt;
    });
    expect(bridgeProcesses()).toHaveLength(1);
    expect(hostAgents()).toHaveLength(1);
    expect(agentLaunches()).toHaveLength(launchesBefore);
    expect(readInbox()).toBe(inboxBefore);
    expect((await taskNow())?.status).toBe('in_progress');
  }, STAGE_MS);

  it('recovers a worker whose agent was killed, with a new agent in the same copy of the repository', async () => {
    const [agent] = hostAgents();
    expect(agent).toBeDefined();
    const head = hostHead();
    const launchesBefore = agentLaunches().length;
    const attemptBefore = await remoteLaunchAttempt();

    signalAll(agent ? [agent.pid] : []);
    await waitUntil(async () => hostAgents().length === 0);
    await waitUntil(async () => (await hostState()).alive === false);
    // The panel ends once the host has drained the run; recovery must not find it still running.
    await waitUntil(async () => bridgeProcesses().length === 0);

    expect(await recoverWorker()).toMatchObject({ ok: true, data: { result: { outcome: 'recovered' } } });
    await waitUntil(async () => hostAgents().length === 1);
    expect(agentLaunches()).toHaveLength(launchesBefore + 1);
    expect(hostHead()).toBe(head);
    expect(await remoteLaunchAttempt()).not.toBe(attemptBefore);
  }, STAGE_MS);

  it('sleeps the team with no agent left on the host, and wakes it with its copy kept', async () => {
    const head = hostHead();

    const asleep = await runOmc(['team', 'sleep', team, '--json']);
    expect(asleep.code, asleep.stderr + asleep.stdout).toBe(0);
    expect(JSON.parse(asleep.stdout)).toMatchObject({ outcome: 'asleep' });
    await waitUntil(async () => hostAgents().length === 0);
    expect((await hostState()).alive).toBe(false);
    expect(existsSync(hostWorktree())).toBe(true);
    expect(hostHead()).toBe(head);

    const awake = await runOmc(['team', 'wake', team, '--json']);
    expect(awake.code, awake.stderr + awake.stdout).toBe(0);
    await waitUntil(async () => hostAgents().length === 1);
    expect((await hostState()).alive).toBe(true);
  }, STAGE_MS);

  it('lets another session take the team over from a window on the leader tmux server, and the sync goes on to that leader', async () => {
    const takeoverFrom = await takeoverWindow();
    let takeover = await runOmc(['team', 'takeover', team, '--json'], NEXT_SESSION, takeoverFrom.env);
    if (takeover.code === 3) {
      const token = (JSON.parse(takeover.stdout) as { confirm_token?: string }).confirm_token ?? '';
      expect(token, takeover.stdout).not.toBe('');
      takeover = await runOmc(['team', 'takeover', team, '--confirm', token, '--json'], NEXT_SESSION, takeoverFrom.env);
    }
    expect(takeover.code, takeover.stderr + takeover.stdout).toBe(0);
    const config = await readTeamConfig(team, fx().leaderRepo);
    expect(config?.leader_session_id).toBe(NEXT_SESSION);
    expect(config?.leader_pane_id).toBe(takeoverFrom.pane);

    await hostCommandDone(commitOnHost('after-takeover'));
    await messageFromHost(BODY_TAKEOVER);
    await waitUntil(async () => leaderHas(BODY_TAKEOVER));
    expect(hostAgents()).toHaveLength(1);
  }, STAGE_MS);

  it('finishes the held task: the commit, the file and the completion reach the leader, and the agent stays on the host', async () => {
    await hostCommandDone(commitOnHost('finished'));
    const head = hostHead();
    const hostFile = join(hostStateRoot(), 'workers', REMOTE, 'files', 'out', 'report.txt');
    const leaderFile = join(workerDirOnLeader(), 'files', 'out', 'report.txt');
    await hostCommandDone(runOnHost(`mkdir -p ${shellQuote(dirname(hostFile))} && echo finished > ${shellQuote(hostFile)}`));
    const written = sha256(readFileSync(hostFile));
    await waitUntil(async () => existsSync(leaderFile) && sha256(readFileSync(leaderFile)) === written);
    expect((await taskNow())?.status).toBe('in_progress');

    // The release ends the hold: the agent completes its task and stays idle.
    writeFileSync(join(fx().hold, 'release'), '');
    await waitUntil(async () => agentErrors().length > 0 || (await taskNow())?.status === 'completed');
    // The entry leaves the outbox once the agent has the leader's answer. The next stage kills the bridge, so the answer is waited for here.
    await waitUntil(async () => agentErrors().length > 0 || !hostOutboxOps().includes('transition-task-status'));
    expect(agentErrors(), 'the host agent finishes its task').toEqual([]);
    const task = await taskNow();
    expect(task?.status).toBe('completed');
    expect(task?.owner).toBe(REMOTE);
    expect(task?.result).toMatch(/Subagent skip reason: \S/);
    expect(leaderBranchHead()).toBe(head);
    expect(hostAgents()).toHaveLength(1);
  }, STAGE_MS);

  it('shuts the team down with a commit and a message from the host, and the unmerged work stays with the leader', async () => {
    // The bridge is stopped first, as a lost panel leaves it: the agent keeps running on the host, and no sync reaches the leader from here
    // on. The commit and the message are made on the host, and the shutdown has to bring the commit and the message to the leader by itself.
    const bridges = bridgeProcesses();
    expect(bridges).toHaveLength(1);
    signalAll([...bridges, ...childrenOf(bridges)].map((proc) => proc.pid));
    await waitUntil(async () => bridgeProcesses().length === 0);
    expect(hostAgents()).toHaveLength(1);

    await hostCommandDone(commitOnHost('last-second'));
    const last = hostHead();
    // The send runs in the background on the host, and the test waits only until its entry is in the host's outbox. Before the shutdown,
    // the leader has neither the message nor the commit.
    await hostCommandDone(runOnHost(`${sendCommand(BODY_LAST)} >/dev/null 2>&1 </dev/null & echo $! > ${shellQuote(backgroundSendPidFile())}`));
    await waitUntil(async () => hostOutboxHas(BODY_LAST));
    expect(leaderHas(BODY_LAST)).toBe(false);
    expect(leaderBranchHead()).not.toBe(last);

    const closed = await runOmc(['team', 'shutdown', team], NEXT_SESSION);
    // A send still running ends here, so that it does not write into the host's home while the assertions below read it.
    endBackgroundSend();
    // The worker commits are reachable from no other branch, so the worktree and its branch are preserved with the team state, and the
    // shutdown reports the preservation rather than success: the branch with the commits remains in the leader's repository.
    expect(closed.code, closed.stdout).not.toBe(0);
    expect(closed.stderr + closed.stdout).toContain('worktrees_preserved');
    expect(leaderBranchHead()).toBe(last);
    // The host keeps an outbox entry until the leader's reply is in, and the shutdown's sync ends only once the host has drained, so the
    // message is in the leader's mailbox by then.
    expect(leaderHas(BODY_LAST)).toBe(true);
    expect(existsSync(hostWorkerDir())).toBe(false);
    expect(hostAgents()).toHaveLength(0);
    // A preserved shutdown keeps the team state for the follow-up shutdown: the state is checked here, so a loss is named by this stage.
    expect(await readTeamConfig(team, fx().leaderRepo), 'team state after the preserved shutdown').not.toBeNull();
  }, STAGE_MS);

  it('writes the remote.log of the worker in order: each lost connection is followed by a new one', () => {
    const log = readTextIfPresent(join(workerDirOnLeader(), 'remote.log')) ?? '';
    // Each line starts with its time and a space; the checks below compare the message after it.
    const lines = log
      .split('\n')
      .filter((text) => text !== '')
      .map((text) => text.slice(text.indexOf(' ') + 1));
    expect(inOrder(lines, ['connection opened', 'connection ended', 'connection opened'])).toBe(true);
    const endings = lines.flatMap((text, index) => (text.startsWith('connection ended') ? [index] : []));
    const lastEnding = endings[endings.length - 1] ?? -1;
    expect(lastEnding, 'a lost connection in the log').toBeGreaterThanOrEqual(0);
    expect(lines.slice(lastEnding + 1).some((text) => text.startsWith('connection opened'))).toBe(true);
    // The log names no message and no token.
    expect(claimTokens().length, 'the claim of the held task').toBeGreaterThan(0);
    for (const secret of [BODY_WORK, BODY_LAST, BODY_OUTAGE, BODY_LEADER, BODY_TAKEOVER, ...claimTokens()]) {
      expect(log).not.toContain(secret);
    }
  });

  it('merges the worker branch, closes the team again as cleaned, and a new team with the same name starts', async () => {
    const previous = team;
    git(fx().leaderRepo, ['merge', '--no-edit', `omc-team/${previous}/${REMOTE}`]);
    const closed = await runOmc(['team', 'shutdown', previous], NEXT_SESSION);
    expect(closed.code, closed.stderr + closed.stdout).toBe(0);
    expect(closed.stdout).toContain(`Team shutdown complete: ${previous}`);

    // With the release file of the previous hold the next agent would finish its task at once, so it is removed before the new team starts.
    rmSync(join(fx().hold, 'release'), { force: true });
    await startTeamRun();
    expect(team).toBe(previous);
  }, STAGE_MS);
});
