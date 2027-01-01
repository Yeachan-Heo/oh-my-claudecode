/**
 * A team with one worker on another computer, from its start to its shutdown. The leader runs `omc team 1:claude,1:codex@build` with
 * the OMC CLI of bridge/cli.cjs in a real tmux server; the host runs its runner (scripts/remote-serve.mjs) in its own home, as the
 * forced command of an ssh key does. A fake ssh stands for the connection, and fake agents stand for claude and codex: they print the
 * idle prompt and then run the shell commands the test writes into their command folder, so the test makes commits and messages on the
 * host the way an agent would. Each stage is one test, in order, so a failing stage names the step that broke. The package is built
 * before the tests: both sides load dist/team, and the leader starts bridge/cli.cjs. Skipped on Windows and without tmux.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawn, spawnSync } from 'child_process';
import { once } from 'events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { readTeamConfig } from '../team/monitor.js';
import { readRemoteLink } from '../team/remote-link.js';
import { absPath, TeamPaths } from '../team/state-paths.js';
import { teamListTasks } from '../team/team-ops.js';
import type { TeamTask } from '../team/types.js';

const REPO_ROOT = join(import.meta.dirname, '../..');
const OMC_CLI = join(REPO_ROOT, 'bridge/cli.cjs');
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
/** What a leader must not inherit from the shell that runs the suite: it would name another session, pane or worker. */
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
];
/** The longest wait for a condition. Each check decides the outcome; the bound only ends a wait that never holds. */
const WAIT_MS = 120_000;
const POLL_MS = 100;
/** The longest one stage may take, including the waits of its conditions and the commands it runs. */
const STAGE_MS = 600_000;
const TMUX_AGENT = process.platform !== 'win32' && spawnSync('tmux', ['-V']).status === 0;

/** The messages the test sends from the host, each with its own body so the leader's copy of it can be found. */
const BODY_WORK = 'work message sent before the link drops';
const BODY_LAST = 'last second message sent before the team closes';

interface Fixture {
  root: string;
  leaderRepo: string;
  leaderHome: string;
  leaderUser: string;
  leaderBin: string;
  sshBin: string;
  hostRepo: string;
  hostHome: string;
  hostUser: string;
  hostBin: string;
  hostCommands: string;
  hostTmux: string;
  /** While this file exists, the fake ssh refuses connections, as a host that cannot be reached does. */
  linkDown: string;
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
let claimToken = '';
let leaderSocket: string | undefined;
let commandCount = 0;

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

/** Polls `check` until it holds, for up to WAIT_MS. The deadline only bounds the wait; the check decides the outcome. */
async function waitUntil(check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error(`the condition did not hold within ${WAIT_MS} ms`);
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

function writeExecutable(path: string, text: string): void {
  writeFileSync(path, text, { mode: 0o755 });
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

/** The environment of the leader's `omc` commands: its own OMC home and home, the session of the caller, and the fake ssh first. */
function leaderEnv(session: string): NodeJS.ProcessEnv {
  const f = fx();
  const env: NodeJS.ProcessEnv = { ...process.env, ...GIT_IDENTITY };
  for (const name of INHERITED_LEADER_ENV) delete env[name];
  return {
    ...env,
    OMC_HOME: f.leaderHome,
    HOME: f.leaderUser,
    USERPROFILE: f.leaderUser,
    CLAUDE_SESSION_ID: session,
    PATH: [f.leaderBin, f.sshBin, process.env.PATH ?? ''].join(delimiter),
  };
}

/** Runs the OMC CLI of the leader in the leader's repository, as the user would in a shell of that session. */
function runOmc(args: string[], session = LEADER_SESSION): Run {
  const result = spawnSync(process.execPath, [OMC_CLI, ...args], {
    cwd: fx().leaderRepo,
    env: leaderEnv(session),
    encoding: 'utf8',
    timeout: STAGE_MS,
  });
  return { code: result.status ?? -1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/** A team API call of the leader; its JSON envelope is returned. The envelope's `ok` and `data` are the answer. */
function teamApi(operation: string, input: Record<string, unknown>): Record<string, unknown> {
  const run = runOmc(['team', 'api', operation, '--input', JSON.stringify(input), '--json']);
  expect(run.code, run.stderr + run.stdout).toBe(0);
  return JSON.parse(run.stdout) as Record<string, unknown>;
}

function processes(): Proc[] {
  const listing = execFileSync('ps', ['-eo', 'pid=,ppid=,args='], { encoding: 'utf8' });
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

/** The host agents of the worker: the fake codex the host starts, as one process per agent. */
function hostAgents(): Proc[] {
  const agent = join(fx().hostBin, 'codex');
  return processes().filter((proc) => proc.args.includes(agent));
}

/** The launch attempt of every agent the host has started, one per line, oldest first. */
function agentLaunches(): string[] {
  const log = join(fx().root, 'host-agent.log');
  return existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter((text) => text !== '') : [];
}

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...filesUnder(path));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

/** Whether the leader keeps `text` anywhere in its OMC state: the mailbox of the team, or the history a shutdown writes. */
function leaderHas(text: string): boolean {
  return filesUnder(join(fx().leaderRepo, '.omc')).some((file) => readFileSync(file, 'utf8').includes(text));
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

function hostHead(): string {
  return git(join(hostWorkerDir(), 'worktree'), ['rev-parse', 'HEAD']).trim();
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
async function hostCommandDone(id: string): Promise<void> {
  const base = join(fx().hostCommands, `cmd-${id}.sh`);
  await waitUntil(async () => existsSync(`${base}.done`));
  const output = readFileSync(`${base}.out`, 'utf8');
  expect(readFileSync(`${base}.done`, 'utf8').trim(), output).toBe('0');
}

function hostWorktree(): string {
  return join(hostWorkerDir(), 'worktree');
}

function commitOnHost(name: string): string {
  return runOnHost(`cd ${shellQuote(hostWorktree())} && echo ${name} > ${name}.txt && git add -- ${name}.txt && git commit -q -m ${shellQuote(`Remote ${name}`)}`);
}

function messageFromHost(body: string): string {
  const input = { team_name: team, from_worker: REMOTE, to_worker: 'leader-fixed', body };
  return runOnHost(`omc team api send-message --input ${shellQuote(JSON.stringify(input))} --json`);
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

function leaderHasCommit(sha: string): boolean {
  const result = spawnSync('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd: fx().leaderRepo, stdio: 'ignore' });
  return result.status === 0;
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

/** The launch attempt the leader records for the remote worker's provider session, or null when it records none. */
function providerAttempt(): unknown {
  const file = join(workerDirOnLeader(), 'provider-session.json');
  if (!existsSync(file)) return null;
  const record = JSON.parse(readFileSync(file, 'utf8')) as { launch_attempt_id?: unknown };
  return record.launch_attempt_id ?? null;
}

/** Asks the leader to recover the remote worker, and returns the envelope of the answer. */
function recoverWorker(): Record<string, unknown> {
  return teamApi('recover-worker', { team_name: team, worker: REMOTE });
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
    sshBin: join(root, 'ssh-bin'),
    hostRepo,
    hostHome: join(root, 'host-home'),
    hostUser: join(root, 'host-user'),
    hostBin: join(root, 'host-bin'),
    hostCommands: join(root, 'host-commands'),
    hostTmux: realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-tmux-'))),
    linkDown: join(root, 'link-down'),
  };
  for (const dir of [f.leaderHome, f.leaderUser, f.leaderBin, f.sshBin, f.hostHome, f.hostUser, f.hostBin, f.hostCommands]) {
    mkdirSync(dir, { recursive: true });
  }

  // The leader's registry names the host; its root is the host's clone, which the host trusts.
  writeFileSync(join(f.leaderHome, 'ssh-hosts.json'), JSON.stringify([{ name: HOST, host: 'build.invalid', root: hostRepo }]));
  writeFileSync(join(f.hostHome, 'remote-workspaces.json'), JSON.stringify([hostRepo]));
  writeFileSync(join(f.hostHome, 'remote-ceiling.json'), JSON.stringify({ permission_mode: 'bypassPermissions' }));
  writeFileSync(join(f.hostHome, 'remote-grants.json'), JSON.stringify({ [GRANT]: { ops: ['task', 'worker'] } }));

  writeExecutable(join(f.leaderBin, 'claude'), idleAgentScript('fake claude'));
  writeExecutable(join(f.hostBin, 'codex'), hostAgentScript(f));
  writeExecutable(join(f.sshBin, 'ssh'), fakeSshScript(f));
  return f;
}

/** A fake agent that prints the idle prompt and runs until it is stopped. */
function idleAgentScript(label: string): string {
  return [
    '#!/bin/sh',
    `case "$1" in --version) echo ${shellQuote(label)}; exit 0 ;; esac`,
    "printf '%s\\n' '❯ '",
    "trap 'exit 0' TERM HUP INT",
    'while :; do sleep 0.2; done',
    '',
  ].join('\n');
}

/**
 * The fake codex of the host: it records its launch attempt, prints the idle prompt, and runs each command the test queues in the
 * command folder, once, in its own cwd. Its output and exit code are kept next to the command.
 */
function hostAgentScript(f: Fixture): string {
  return [
    '#!/bin/sh',
    'case "$1" in --version) echo "fake codex"; exit 0 ;; esac',
    `echo "$OMC_WORKER_LAUNCH_ATTEMPT_ID" >> ${shellQuote(join(f.root, 'host-agent.log'))}`,
    "printf '%s\\n' '❯ '",
    "trap 'exit 0' TERM HUP INT",
    'while :; do',
    `  for file in ${shellQuote(f.hostCommands)}/cmd-*.sh; do`,
    '    [ -f "$file" ] || continue',
    '    [ -f "$file.done" ] && continue',
    '    sh "$file" > "$file.out" 2>&1',
    '    echo "$?" > "$file.done"',
    '  done',
    '  sleep 0.2',
    'done',
    '',
  ].join('\n');
}

/**
 * The fake ssh of the leader: the options and the target are dropped; the remote command of the client, if it has one, becomes
 * SSH_ORIGINAL_COMMAND, as sshd sets it; then the host's runner runs in the host's environment, as the forced command does.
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
    'if [ "$#" -gt 0 ]; then SSH_ORIGINAL_COMMAND="$*"; export SSH_ORIGINAL_COMMAND; else unset SSH_ORIGINAL_COMMAND; fi',
    ...exported,
    `exec ${shellQuote(process.execPath)} ${shellQuote(REMOTE_SERVE)} --grant ${GRANT}`,
    '',
  ].join('\n');
}

describe.skipIf(!TMUX_AGENT)('remote team end to end', () => {
  beforeAll(() => {
    if (!existsSync(OMC_CLI) || !existsSync(BUILT_HOST_RUN) || !existsSync(REMOTE_SERVE)) {
      throw new Error('bridge/cli.cjs and dist/team are missing: build first with npm run build');
    }
    fixture = makeFixture();
  });

  afterAll(async () => {
    // Ends what the stages started, whether they passed or not: the leader's tmux server, the host's, and every process under the fixture.
    const f = fixture;
    if (f === undefined) return;
    // A stage that failed after the start may not have read the socket yet, so the config is read again.
    const socket = leaderSocket ?? (team === '' ? undefined : (await readTeamConfig(team, f.leaderRepo))?.tmux_server_identity?.socket_path);
    if (socket !== undefined) spawnSync('tmux', ['-S', socket, 'kill-server'], { stdio: 'ignore' });
    spawnSync('tmux', ['-L', HOST_TMUX_SOCKET, 'kill-server'], { env: hostEnvironment(f), stdio: 'ignore' });
    try {
      signalAll(processes().filter((proc) => proc.args.includes(f.root)).map((proc) => proc.pid));
    } catch {
      // No process listing: the fixture is removed below in any case.
    }
    rmSync(f.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    rmSync(f.hostTmux, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('starts a team with a claude here and a codex on the host, and the host runs one agent', async () => {
    const started = runOmc(['team', '1:claude,1:codex@build', TASK]);
    expect(started.code, started.stderr + started.stdout).toBe(0);
    const name = /^Team started: (\S+)/m.exec(started.stdout)?.[1];
    expect(name, started.stdout).toBeDefined();
    team = name ?? '';

    const config = await readTeamConfig(team, fx().leaderRepo);
    const remote = config?.workers.find((worker) => worker.name === REMOTE)?.remote;
    expect(remote).toMatchObject({ host: HOST, workspace: fx().hostRepo });
    expect(config?.workers.find((worker) => worker.name === LOCAL)?.remote).toBeUndefined();
    workerId = remote?.worker_id ?? '';
    leaderSocket = config?.tmux_server_identity?.socket_path;

    await waitUntil(async () => (await hostState()).alive === true);
    expect(hostAgents()).toHaveLength(1);
    await waitUntil(async () => (await leaderLink())?.state === 'connected');
  }, STAGE_MS);

  it('takes the task, commits and sends a message from the host, and the leader has both', async () => {
    const task = (await teamListTasks(team, fx().leaderRepo)).find((entry) => entry.owner === REMOTE);
    expect(task, 'a task owned by the remote worker').toBeDefined();
    taskId = task?.id ?? '';

    await hostCommandDone(runOnHost(`omc team api claim-task --input ${shellQuote(JSON.stringify({ team_name: team, task_id: taskId, worker: REMOTE }))} --json`));
    await waitUntil(async () => (await taskNow())?.claim?.owner === REMOTE);
    claimToken = (await taskNow())?.claim?.token ?? '';
    expect(claimToken).not.toBe('');

    const id = commitOnHost('first');
    await hostCommandDone(id);
    const head = hostHead();
    await waitUntil(async () => leaderBranchHead() === head);

    await hostCommandDone(messageFromHost(BODY_WORK));
    await waitUntil(async () => leaderHas(BODY_WORK));
    expect(hostAgents()).toHaveLength(1);
  }, STAGE_MS);

  it('keeps the host agent running through a lost connection, and syncs again once the link is back', async () => {
    const bridges = bridgeProcesses();
    expect(bridges).toHaveLength(1);

    writeFileSync(fx().linkDown, '');
    signalAll(childrenOf(bridges).map((proc) => proc.pid));
    await waitUntil(async () => (await leaderLink())?.state === 'reconnecting');
    expect(hostAgents()).toHaveLength(1);
    expect(bridgeProcesses().map((proc) => proc.pid)).toEqual(bridges.map((proc) => proc.pid));

    await hostCommandDone(commitOnHost('during-outage'));
    const head = hostHead();
    rmSync(fx().linkDown);
    await waitUntil(async () => (await leaderLink())?.state === 'connected');
    await waitUntil(async () => leaderBranchHead() === head);
    expect(hostAgents()).toHaveLength(1);
  }, STAGE_MS);

  it('recovers a worker whose bridge was killed mid-task: one agent, the same inbox, and the claim from before the failure', async () => {
    const inboxBefore = readInbox();
    const attemptBefore = providerAttempt();
    const launchesBefore = agentLaunches().length;

    const bridges = bridgeProcesses();
    expect(bridges).toHaveLength(1);
    signalAll([...bridges, ...childrenOf(bridges)].map((proc) => proc.pid));
    await waitUntil(async () => bridgeProcesses().length === 0);
    expect(hostAgents()).toHaveLength(1);

    const recovered = recoverWorker();
    expect(recovered).toMatchObject({ ok: true, data: { result: { outcome: 'recovered' } } });
    expect(hostAgents()).toHaveLength(1);
    expect(agentLaunches()).toHaveLength(launchesBefore);
    expect(readInbox()).toBe(inboxBefore);
    expect(providerAttempt()).not.toBe(attemptBefore);

    const completed = teamApi('transition-task-status', {
      team_name: team,
      task_id: taskId,
      from: 'in_progress',
      to: 'completed',
      claim_token: claimToken,
      result: 'done',
    });
    expect(completed).toMatchObject({ ok: true });
    expect((await taskNow())?.status).toBe('completed');
  }, STAGE_MS);

  it('recovers a worker whose agent was killed, with a new agent in the same copy of the repository', async () => {
    const [agent] = hostAgents();
    expect(agent).toBeDefined();
    const head = hostHead();
    const launchesBefore = agentLaunches().length;

    signalAll(agent ? [agent.pid] : []);
    await waitUntil(async () => hostAgents().length === 0);
    await waitUntil(async () => (await hostState()).alive === false);

    expect(recoverWorker()).toMatchObject({ ok: true, data: { result: { outcome: 'recovered' } } });
    await waitUntil(async () => hostAgents().length === 1);
    expect(agentLaunches()).toHaveLength(launchesBefore + 1);
    expect(hostHead()).toBe(head);
  }, STAGE_MS);

  it('sleeps the team with no agent left on the host, and wakes it with its copy kept', async () => {
    const head = hostHead();

    const asleep = runOmc(['team', 'sleep', team, '--json']);
    expect(asleep.code, asleep.stderr + asleep.stdout).toBe(0);
    expect(JSON.parse(asleep.stdout)).toMatchObject({ outcome: 'asleep' });
    await waitUntil(async () => hostAgents().length === 0);
    expect((await hostState()).alive).toBe(false);
    expect(existsSync(hostWorktree())).toBe(true);
    expect(hostHead()).toBe(head);

    const awake = runOmc(['team', 'wake', team, '--json']);
    expect(awake.code, awake.stderr + awake.stdout).toBe(0);
    await waitUntil(async () => hostAgents().length === 1);
    expect((await hostState()).alive).toBe(true);
  }, STAGE_MS);

  it('lets another session take the team over, and the sync goes on to that leader', async () => {
    let takeover = runOmc(['team', 'takeover', team, '--json'], NEXT_SESSION);
    if (takeover.code === 3) {
      const token = (JSON.parse(takeover.stdout) as { confirm_token?: string }).confirm_token ?? '';
      expect(token, takeover.stdout).not.toBe('');
      takeover = runOmc(['team', 'takeover', team, '--confirm', token, '--json'], NEXT_SESSION);
    }
    expect(takeover.code, takeover.stderr + takeover.stdout).toBe(0);
    expect((await readTeamConfig(team, fx().leaderRepo))?.leader_session_id).toBe(NEXT_SESSION);

    await hostCommandDone(commitOnHost('after-takeover'));
    const head = hostHead();
    await waitUntil(async () => leaderBranchHead() === head);
    expect(hostAgents()).toHaveLength(1);
  }, STAGE_MS);

  it('shuts the team down right after a commit and a message on the host, and the leader keeps both', async () => {
    await hostCommandDone(commitOnHost('last-second'));
    const last = hostHead();
    await hostCommandDone(messageFromHost(BODY_LAST));

    const closed = runOmc(['team', 'shutdown', team], NEXT_SESSION);
    expect(closed.code, closed.stderr + closed.stdout).toBe(0);
    expect(leaderHasCommit(last)).toBe(true);
    expect(leaderHas(BODY_LAST)).toBe(true);
    expect(existsSync(hostWorkerDir())).toBe(false);
    expect(hostAgents()).toHaveLength(0);
  }, STAGE_MS);
});
