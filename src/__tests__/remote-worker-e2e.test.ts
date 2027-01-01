/**
 * A remote worker on this host, end to end: the runner (scripts/remote-serve.mjs), the worker modules of dist/team, the OMC CLI in
 * bridge/cli.cjs, and a fake agent in tmux. The bundle, prepare and stop steps need no tmux and run wherever the runner runs; the
 * steps with an agent need tmux on a POSIX host and are skipped otherwise. The package is built before the tests: the runner loads
 * dist/team, and the agent runs bridge/cli.cjs.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawn, spawnSync } from 'child_process';
import { createHash, randomUUID } from 'crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { once } from 'events';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';

const REPO_ROOT = join(import.meta.dirname, '../..');
const REMOTE_SERVE = join(REPO_ROOT, 'scripts/remote-serve.mjs');
const OMC_CLI = join(REPO_ROOT, 'bridge/cli.cjs');
const TEAM = 'demo-team';
const WORKER = 'w1';
const WORKER_ID = 'demo-team-w1-0123456789abcdef';
const GRANT = 'b';
/** Unique per run: a stop signals every process that carries the launch attempt, so two test files must not share one. */
const ATTEMPT = `attempt-${randomUUID()}`;
/** The launch mark the startup trigger ends with: the first 12 characters of the attempt (buildStartupInboxTrigger). */
const LAUNCH_MARK = `[launch:${ATTEMPT.slice(0, 12)}]`;
const MESSAGE = '{"team_name":"demo-team","from_worker":"w1","to_worker":"leader-fixed","body":"ACK"}';
const TMUX_SOCKET = 'omc-remote';
const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};
/** The longest wait for the agent to show in the files or in the state. It bounds the wait; each check decides the outcome. */
const WAIT_MS = 30_000;
const POLL_MS = 100;
const TMUX_AGENT = process.platform !== 'win32' && spawnSync('tmux', ['-V']).status === 0;

type WireEvent = Record<string, unknown>;

let root: string;
let home: string;
let repo: string;
let tmuxDir: string;

/**
 * The directory of the test root. The host trusts an agent binary only outside the system temp dirs, so the root lives in the
 * repository cache, and tmux keeps its short socket in the temp dir.
 */
function repoCache(): string {
  const cache = join(REPO_ROOT, 'node_modules', '.cache');
  mkdirSync(cache, { recursive: true });
  return cache;
}

function agentBin(): string {
  return join(root, 'agent-bin');
}

function agentLog(): string {
  return join(root, 'agent.log');
}

/** The environment of every host process of the test: its own home and tmux socket, and the fake agent first on the PATH. */
function hostEnv(): Record<string, string | undefined> {
  return {
    ...process.env,
    OMC_HOME: home,
    HOME: root,
    USERPROFILE: root,
    TMUX_TMPDIR: tmuxDir,
    PATH: [agentBin(), process.env.PATH ?? ''].join(delimiter),
  };
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_IDENTITY } });
}

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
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

/** The spec a leader sends in worker_prepare. It names no grant: the host adds the grant of the request. */
function specFor(base: string): Record<string, unknown> {
  return { repo, team: TEAM, worker: WORKER, agent: 'claude', model: null, effort: null, role: null, base_commit: base };
}

function workerDir(): string {
  return join(home, 'remote-workers', WORKER_ID);
}

/** The team state of the worker: the mailbox of the worker lives here when a message is delivered locally. */
function stateRoot(): string {
  return join(workerDir(), '.omc', 'state', 'team', TEAM);
}

/** The outbox entries of the worker home, in the order they were made. */
function outboxEntries(): string[] {
  const dir = join(workerDir(), 'outbox');
  return existsSync(dir) ? readdirSync(dir).filter((name) => /^\d{12}-.+\.json$/.test(name)).sort() : [];
}

/** The launches the fake agent has made, one attempt id per line. */
function agentLaunches(): string[] {
  return existsSync(agentLog()) ? readFileSync(agentLog(), 'utf8').split('\n').filter((text) => text !== '') : [];
}

/** The text of the worker's pane: its whole history, with wrapped lines joined. */
function paneText(): string {
  return execFileSync('tmux', ['-L', TMUX_SOCKET, 'capture-pane', '-p', '-J', '-S', '-', '-t', `=${WORKER_ID}:`], {
    env: hostEnv(),
    encoding: 'utf8',
  });
}

/** How many times the leader's command was typed into the agent's pane. The command ends with the launch mark of its attempt. */
function typedCommands(): number {
  return paneText().split(LAUNCH_MARK).length - 1;
}

/** The exit record of the last agent of the worker, or null while no agent has ended. */
function exitRecord(): Record<string, unknown> | null {
  const file = join(workerDir(), 'exit.json');
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>) : null;
}

/**
 * Runs the runner once for `grant`, with `input` on stdin, and returns what it wrote to stdout. Every run gets the same test home and
 * tmux socket, so the agent one run starts is the agent the next runs see.
 */
async function serve(grant: string, input: Buffer | string): Promise<{ out: Buffer; code: number | null }> {
  const env = hostEnv();
  delete env.SSH_ORIGINAL_COMMAND;
  const child = spawn(process.execPath, [REMOTE_SERVE, '--grant', grant], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const chunks: Buffer[] = [];
  child.stdout?.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
  });
  child.stdin?.on('error', () => {});
  child.stdin?.end(input);
  const [code] = (await once(child, 'close')) as [number | null];
  return { out: Buffer.concat(chunks), code };
}

/** Moves a bundle of a leader commit to the host, prepares the worker on that commit, and returns the commit. */
async function prepareWorker(): Promise<string> {
  const leader = join(root, 'leader');
  git(root, ['clone', '-q', repo, leader]);
  writeFileSync(join(leader, 'work.txt'), 'work\n');
  git(leader, ['add', 'work.txt']);
  git(leader, ['commit', '-q', '-m', 'work']);
  const head = git(leader, ['rev-parse', 'HEAD']).trim();
  const file = join(root, 'leader.bundle');
  git(leader, ['bundle', 'create', file, 'HEAD']);
  const bundle = readFileSync(file);
  const request = { op: 'worker_put', worker_id: WORKER_ID, kind: 'bundle', size: bundle.length, sha256: sha256(bundle) };
  const put = await serve(GRANT, Buffer.concat([Buffer.from(line(request)), bundle]));
  expect(eventsOf(put.out)).toEqual([{ event: 'stored', sha256: sha256(bundle) }]);
  const prepared = await serve(GRANT, line({ op: 'worker_prepare', worker_id: WORKER_ID, spec: specFor(head) }));
  expect(eventsOf(prepared.out)).toEqual([expect.objectContaining({ event: 'prepared', worker_id: WORKER_ID })]);
  return head;
}

/** Polls `check` until it holds, for up to WAIT_MS. The deadline only bounds the wait; the check decides the outcome. */
async function waitUntil(check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error(`the condition did not hold within ${WAIT_MS} ms`);
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

function shellQuote(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

/**
 * The fake agent: the `claude` the host starts. It records its launch, sends one message through the team API, and runs until it
 * is stopped. The message call waits for an answer that never comes here, so it runs in the background, and the agent ends it too.
 */
function writeFakeAgent(): void {
  const script = [
    '#!/bin/sh',
    // The idle prompt the host waits for before it types the leader's command.
    "printf '%s\\n' '❯ '",
    `omc team api send-message --input ${shellQuote(MESSAGE)} --json >> ${shellQuote(join(root, 'api.log'))} 2>&1 &`,
    'sender=$!',
    'sleep 3600 &',
    'waiter=$!',
    'trap \'kill "$sender" "$waiter" 2>/dev/null; exit 0\' TERM HUP INT',
    // The launch line comes last: once a test reads it, the children and the trap are in place.
    `echo "$OMC_WORKER_LAUNCH_ATTEMPT_ID" >> ${shellQuote(agentLog())}`,
    'wait "$waiter"',
    '',
  ].join('\n');
  writeFileSync(join(agentBin(), 'claude'), script, { mode: 0o755 });
}

function endTmuxServer(): void {
  try {
    execFileSync('tmux', ['-L', TMUX_SOCKET, 'kill-server'], { env: hostEnv(), stdio: 'ignore' });
  } catch {
    // No tmux, or no server of this test to end.
  }
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(repoCache(), 'omc-remote-worker-e2e-')));
  home = join(root, 'home');
  repo = join(root, 'repo');
  tmuxDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-tmux-')));
  mkdirSync(home);
  mkdirSync(repo);
  git(repo, ['init', '-q']);
  // The runtime state of OMC is ignored, as in any repository OMC works in, so a worktree with it is still clean.
  writeFileSync(join(repo, '.gitignore'), '.omc/\n');
  writeFileSync(join(repo, 'README.md'), 'base\n');
  git(repo, ['add', '.gitignore', 'README.md']);
  git(repo, ['commit', '-q', '-m', 'base']);
  repo = realpathSync.native(repo);
  writeFileSync(join(home, 'remote-workspaces.json'), JSON.stringify([repo]));
  writeFileSync(join(home, 'remote-ceiling.json'), JSON.stringify({ permission_mode: 'bypassPermissions' }));
  writeFileSync(join(home, 'remote-grants.json'), JSON.stringify({ [GRANT]: { ops: ['task', 'worker'] } }));
  mkdirSync(agentBin());
});

afterEach(async () => {
  // The directories are kept in locals: this hook may still run when the next test has assigned the globals.
  const dirs = [root, tmuxDir];
  endTmuxServer();
  try {
    // Ending the tmux server stops the agent, and the host writes its exit record only once the agent has ended.
    if (existsSync(join(workerDir(), 'run.json'))) await waitUntil(async () => exitRecord() !== null);
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, WAIT_MS * 2);

describe('remote worker end to end', () => {
  it('prepares a worker from a bundle of the leader, and stops it with keep and then with remove', async () => {
    const head = await prepareWorker();

    const state = await serve(GRANT, line({ op: 'worker_state', worker_id: WORKER_ID }));
    expect(eventsOf(state.out)).toEqual([expect.objectContaining({ event: 'state', alive: false, drained: true, head })]);

    const keep = await serve(GRANT, line({ op: 'worker_stop', worker_id: WORKER_ID, mode: 'keep' }));
    expect(eventsOf(keep.out)).toEqual([{ event: 'stopped' }]);
    expect(existsSync(join(workerDir(), 'worktree'))).toBe(true);

    const remove = await serve(GRANT, line({ op: 'worker_stop', worker_id: WORKER_ID, mode: 'remove', fetched_head: head }));
    expect(eventsOf(remove.out)).toEqual([{ event: 'stopped' }]);
    expect(existsSync(workerDir())).toBe(false);
  }, 120_000);
});

describe.skipIf(!TMUX_AGENT)('remote worker with an agent in tmux', () => {
  beforeEach(() => {
    writeFakeAgent();
  });

  it('keeps the agent running after the connection closes, and queues its message in the outbox, not the local mailbox', async () => {
    expect(existsSync(OMC_CLI)).toBe(true);
    const head = await prepareWorker();

    const started = await serve(GRANT, line({ op: 'worker_start', worker_id: WORKER_ID, launch_attempt_id: ATTEMPT }));
    expect(eventsOf(started.out)).toEqual([expect.objectContaining({ event: 'state', alive: true, run: 1, launch_attempt_id: ATTEMPT })]);

    // The runner of the start has exited, so its connection is closed: the agent is still running.
    const alive = await serve(GRANT, line({ op: 'worker_state', worker_id: WORKER_ID }));
    expect(eventsOf(alive.out)).toEqual([expect.objectContaining({ event: 'state', alive: true })]);

    await waitUntil(async () => outboxEntries().length > 0);
    const [name] = outboxEntries();
    const entry = JSON.parse(readFileSync(join(workerDir(), 'outbox', name), 'utf8')) as Record<string, unknown>;
    expect(entry).toMatchObject({ op: 'send-message', input: expect.objectContaining({ body: 'ACK' }) });
    expect(existsSync(join(stateRoot(), 'mailbox', 'leader-fixed.json'))).toBe(false);

    const keep = await serve(GRANT, line({ op: 'worker_stop', worker_id: WORKER_ID, mode: 'keep' }));
    expect(eventsOf(keep.out)).toEqual([{ event: 'stopped' }]);
    const stopped = await serve(GRANT, line({ op: 'worker_state', worker_id: WORKER_ID }));
    expect(eventsOf(stopped.out)).toEqual([
      expect.objectContaining({ event: 'state', alive: false, exit: expect.objectContaining({ reason: 'terminated' }) }),
    ]);

    // The leader has not answered the message, so the worker is not drained and the host keeps its copy.
    const remove = await serve(GRANT, line({ op: 'worker_stop', worker_id: WORKER_ID, mode: 'remove', fetched_head: head }));
    expect(eventsOf(remove.out)).toEqual([{ event: 'stopped', kept: workerDir(), reason: 'undelivered' }]);
  }, 120_000);

  it('starts one agent for two parallel starts of the same worker', async () => {
    await prepareWorker();
    const start = () => serve(GRANT, line({ op: 'worker_start', worker_id: WORKER_ID, launch_attempt_id: ATTEMPT }));

    const [first, second] = await Promise.all([start(), start()]);
    const answers = [first, second].map((result) => eventsOf(result.out)[0]);
    for (const answer of answers) expect(answer).toMatchObject({ event: 'state', alive: true, run: 1 });
    // One start launches the agent; the other finds the live run and reuses it.
    expect(answers.filter((answer) => answer.reused === true)).toHaveLength(1);

    await waitUntil(async () => agentLaunches().length > 0);
    expect(agentLaunches()).toEqual([ATTEMPT]);
    // The one agent receives the leader's command once.
    await waitUntil(async () => typedCommands() > 0);
    expect(typedCommands()).toBe(1);
  }, 120_000);

  it('types the leader command once, and marks the run started, though the connection of the start has closed', async () => {
    await prepareWorker();
    const started = await serve(GRANT, line({ op: 'worker_start', worker_id: WORKER_ID, launch_attempt_id: ATTEMPT }));
    expect(eventsOf(started.out)).toEqual([expect.objectContaining({ event: 'state', alive: true, run: 1 })]);

    // Nothing the leader sends after the start types the command: the host does it from the agent's own screen.
    await waitUntil(async () => {
      const state = await serve(GRANT, line({ op: 'worker_state', worker_id: WORKER_ID }));
      return eventsOf(state.out)[0]?.started === true;
    });
    expect(typedCommands()).toBe(1);
  }, 120_000);

  it('stops the agent when its grant is revoked, and refuses the next start', async () => {
    await prepareWorker();
    const started = await serve(GRANT, line({ op: 'worker_start', worker_id: WORKER_ID, launch_attempt_id: ATTEMPT }));
    expect(eventsOf(started.out)).toEqual([expect.objectContaining({ event: 'state', alive: true })]);
    await waitUntil(async () => agentLaunches().length > 0);

    execFileSync(process.execPath, [OMC_CLI, 'remote', 'revoke', GRANT], { env: hostEnv(), stdio: 'pipe' });

    // The revoke removes the worker permission, so the host answers no worker operation now: the exit record shows the stop.
    await waitUntil(async () => exitRecord()?.reason === 'terminated');

    const next = await serve(GRANT, line({ op: 'worker_start', worker_id: WORKER_ID, launch_attempt_id: 'attempt-2' }));
    expect(eventsOf(next.out)).toEqual([expect.objectContaining({ event: 'error', code: 'op_not_allowed' })]);
    expect(agentLaunches()).toEqual([ATTEMPT]);
  }, 120_000);
});
