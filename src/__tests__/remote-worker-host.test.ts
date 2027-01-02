/**
 * Remote worker operations on the host, through the real runner (scripts/remote-serve.mjs). The worker host modules load from
 * dist/team, which CI builds before the tests. Covers the worker permission, the operation names, the ownership of a worker by
 * its grant, the bodies of files and bundles that move through the host, the sync of a worker with its first line and its end, and
 * the stop of a worker: keep, and remove with its copy; the probe of the host; the start of a worker's agent in tmux, with a fake
 * agent; and an attach that cannot reach tmux. The tmux server of each test has its own socket directory.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'child_process';
import { createHash } from 'crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { once } from 'events';
import { homedir, tmpdir } from 'os';
import { delimiter, join } from 'path';

const REMOTE_SERVE = join(import.meta.dirname, '../../scripts/remote-serve.mjs');
const WORKER_ID = 'demo-team-w1-0123456789abcdef';
const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};
const TEN_MIB = 10 * 1024 * 1024;
const FILE_LIMIT = 64 * 1024 * 1024;
const TMUX_SOCKET = 'omc-remote';
const TMUX_AVAILABLE = process.platform !== 'win32' && spawnSync('tmux', ['-V']).status === 0;
/** The script(1) of util-linux, which runs a command in a terminal. Empty where there is none. */
const SCRIPT_BIN = process.platform === 'linux' ? spawnSync('sh', ['-c', 'command -v script'], { encoding: 'utf8' }).stdout.trim() : '';
const ATTEMPT = 'attempt-1';
const CHECK = { agent: 'claude', model: null, effort: null, role: null };

type WireEvent = Record<string, unknown>;

let root: string;
let home: string;
let repo: string;
let base: string;
let tmuxDir: string;
let agentBin: string;

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_IDENTITY } });
}

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function line(request: Record<string, unknown>): string {
  return `${JSON.stringify(request)}\n`;
}

/** The spec a leader sends in worker_prepare. It names no grant: the host adds the grant of the request. */
function specFor(): Record<string, unknown> {
  return { repo, team: 'demo-team', worker: 'w1', agent: 'claude', model: null, effort: null, role: null, base_commit: base };
}

/** Starts the runner `script` for `grant`, in the test home. Its stdin is left to the caller. */
function spawnRunner(grant: string, extraEnv: Record<string, string> = {}, script = REMOTE_SERVE): ChildProcess {
  const env: Record<string, string | undefined> = {
    ...process.env,
    OMC_HOME: home,
    HOME: root,
    USERPROFILE: root,
    TMUX_TMPDIR: tmuxDir,
    ...extraEnv,
  };
  if (extraEnv.SSH_ORIGINAL_COMMAND === undefined) delete env.SSH_ORIGINAL_COMMAND;
  return spawn(process.execPath, [script, '--grant', grant], { env, stdio: ['pipe', 'pipe', 'pipe'] });
}

/** Runs the runner once for `grant`, with `input` on stdin, and returns what it wrote to stdout and its exit code. */
async function serve(
  grant: string,
  input: Buffer | string,
  extraEnv: Record<string, string> = {},
  script = REMOTE_SERVE,
): Promise<{ out: Buffer; code: number | null }> {
  const child = spawnRunner(grant, extraEnv, script);
  const chunks: Buffer[] = [];
  child.stdout?.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
  });
  child.stdin?.on('error', () => {});
  child.stdin?.end(input);
  const [code] = (await once(child, 'close')) as [number | null];
  return { out: Buffer.concat(chunks), code };
}

/** Sends a worker_put of `body` for `grant`, with its size and sha256, and returns what the runner answered. */
function upload(grant: string, kind: 'bundle' | 'file', body: Buffer, path?: string): Promise<{ out: Buffer; code: number | null }> {
  const request = {
    op: 'worker_put',
    worker_id: WORKER_ID,
    kind,
    size: body.length,
    sha256: sha256(body),
    ...(path === undefined ? {} : { path }),
  };
  return serve(grant, Buffer.concat([Buffer.from(line(request)), body]));
}

/** The NDJSON events of an output that holds only events. */
function eventsOf(out: Buffer): WireEvent[] {
  return out
    .toString('utf8')
    .split('\n')
    .filter((text) => text !== '')
    .map((text) => JSON.parse(text) as WireEvent);
}

async function prepare(grant = 'b'): Promise<void> {
  const { out } = await serve(grant, line({ op: 'worker_prepare', worker_id: WORKER_ID, spec: specFor() }));
  expect(eventsOf(out)[0]).toMatchObject({ event: 'prepared', worker_id: WORKER_ID });
}

function workerDir(): string {
  return join(home, 'remote-workers', WORKER_ID);
}

/** The team state of the worker: the leader's files for it, and its files in and out, sit under it. */
function teamStateDir(): string {
  return join(workerDir(), '.omc', 'state', 'team', 'demo-team');
}

/** The directory of one area of the worker's files in its team state. */
function filesDir(area: 'in' | 'out'): string {
  return join(teamStateDir(), 'workers', 'w1', 'files', area);
}

/** One file line of the leader for `path`, with its body in one part. */
function fileLine(path: string, body: Buffer): string {
  return line({ event: 'file', path, sha256: sha256(body), part: 0, parts: 1, data: body.toString('base64') });
}

/** Resolves once the output of a child holds `text`. Polls every 20 ms and gives up after 20 s. */
async function outputHolds(chunks: Buffer[], text: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!Buffer.concat(chunks).toString('utf8').includes(text)) {
    if (Date.now() > deadline) throw new Error(`the output did not hold ${text}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** The staged files of bytes that have not been placed. None is left once a request has ended. */
function stagedFiles(): string[] {
  const dir = join(home, 'remote-workers', '.incoming');
  return existsSync(dir) ? readdirSync(dir) : [];
}

/** The PATH of the runner with a fake `claude` first: it answers --version, and otherwise shows the idle prompt and runs until stopped. */
function fakeAgentPath(): string {
  const script = [
    '#!/bin/sh',
    'case "$1" in --version) echo 1.0.0; exit 0 ;; esac',
    "printf '%s\\n' '❯ '",
    'exec sleep 3600',
    '',
  ].join('\n');
  writeFileSync(join(agentBin, 'claude'), script, { mode: 0o755 });
  return [agentBin, process.env.PATH ?? ''].join(delimiter);
}

/** Ends the tmux server of this test, which ends its agents. A missing tmux or server is not an error here. */
function endTmuxServer(): void {
  try {
    execFileSync('tmux', ['-L', TMUX_SOCKET, 'kill-server'], { env: { ...process.env, TMUX_TMPDIR: tmuxDir }, stdio: 'ignore' });
  } catch {
    // No tmux, or no server of this test to end.
  }
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-remote-worker-host-')));
  tmuxDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-tmux-')));
  // The host refuses a CLI binary under a temporary directory (/tmp, /var/tmp), so the fake agent lives under the test home.
  agentBin = realpathSync.native(mkdtempSync(join(homedir(), 'omc-agent-bin-')));
  home = join(root, 'home');
  repo = join(root, 'repo');
  mkdirSync(home);
  mkdirSync(repo);
  git(repo, ['init', '-q']);
  writeFileSync(join(repo, 'README.md'), 'base\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-q', '-m', 'base']);
  base = git(repo, ['rev-parse', 'HEAD']).trim();
  writeFileSync(join(home, 'remote-workspaces.json'), JSON.stringify([realpathSync.native(repo)]));
  writeFileSync(join(home, 'remote-ceiling.json'), JSON.stringify({ permission_mode: 'bypassPermissions' }));
  repo = realpathSync.native(repo);
  writeFileSync(
    join(home, 'remote-grants.json'),
    JSON.stringify({
      b: { ops: ['task', 'worker'] },
      c: { ops: ['task', 'worker'] },
      d: { ops: ['task', 'overview'] },
    }),
  );
});

afterEach(async () => {
  // The directories are kept in locals: this hook may still run when the next test has assigned the globals.
  const dirs = [root, tmuxDir, agentBin];
  endTmuxServer();
  try {
    // Ending the tmux server stops the agent; the host writes its exit record once the agent has ended.
    if (existsSync(join(workerDir(), 'run.json'))) {
      const deadline = Date.now() + 20_000;
      while (!existsSync(join(workerDir(), 'exit.json')) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 60_000);

describe('worker permission', () => {
  it('refuses a worker operation to a grant with task and overview only', async () => {
    const { out } = await serve('d', line({ op: 'worker_state', worker_id: WORKER_ID }));
    expect(eventsOf(out)).toEqual([expect.objectContaining({ event: 'error', code: 'op_not_allowed' })]);
  });

  it('refuses a worker operation to a grant with no entry', async () => {
    const { out } = await serve('e', line({ op: 'worker_state', worker_id: WORKER_ID }));
    expect(eventsOf(out)).toEqual([expect.objectContaining({ event: 'error', code: 'op_not_allowed' })]);
  });

  it('does not take the name worker as an operation, nor an unknown worker_ name', async () => {
    const worker = await serve('b', line({ op: 'worker' }));
    expect(eventsOf(worker.out)).toEqual([expect.objectContaining({ event: 'error', code: 'unsupported_op' })]);
    const unknown = await serve('b', line({ op: 'worker_nope' }));
    expect(eventsOf(unknown.out)).toEqual([expect.objectContaining({ event: 'error', code: 'unsupported_op' })]);
  });

  it('keeps a worker of one grant from another grant, in every operation', async () => {
    await prepare('b');
    const state = await serve('c', line({ op: 'worker_state', worker_id: WORKER_ID }));
    expect(eventsOf(state.out)).toEqual([{ event: 'state', alive: false, drained: true, missing: true }]);
    const get = await serve('c', line({ op: 'worker_get', worker_id: WORKER_ID, kind: 'file', path: 'workers/w1/files/out/a.txt' }));
    expect(eventsOf(get.out)).toEqual([expect.objectContaining({ event: 'error', code: 'worker_not_found' })]);
    const put = await upload('c', 'file', Buffer.from('x'), 'workers/w1/files/in/a.txt');
    expect(eventsOf(put.out)).toEqual([expect.objectContaining({ event: 'error', code: 'worker_not_found' })]);
    const again = await serve('c', line({ op: 'worker_prepare', worker_id: WORKER_ID, spec: specFor() }));
    expect(eventsOf(again.out)).toEqual([expect.objectContaining({ event: 'error', code: 'worker_not_found' })]);
    const stop = await serve('c', line({ op: 'worker_stop', worker_id: WORKER_ID, mode: 'remove', fetched_head: base }));
    expect(eventsOf(stop.out)).toEqual([{ event: 'stopped', missing: true }]);
    expect(existsSync(join(workerDir(), 'worktree'))).toBe(true);
  });

  it('refuses a prepare whose spec names another grant', async () => {
    const { out } = await serve('c', line({ op: 'worker_prepare', worker_id: WORKER_ID, spec: { ...specFor(), grant: 'b' } }));
    expect(eventsOf(out)).toEqual([expect.objectContaining({ event: 'error', code: 'worker_not_found' })]);
  });
});

describe('worker files', () => {
  it('reports the base commit of a prepared worker', async () => {
    await prepare();
    const { out } = await serve('b', line({ op: 'worker_state', worker_id: WORKER_ID }));
    expect(eventsOf(out)).toEqual([
      expect.objectContaining({ event: 'state', alive: false, drained: true, head: base, dirty: false }),
    ]);
  });

  it('refuses a file before worker_prepare with worker_not_found', async () => {
    const { out } = await upload('b', 'file', Buffer.from('x'), 'workers/w1/files/in/a.txt');
    expect(eventsOf(out)).toEqual([expect.objectContaining({ event: 'error', code: 'worker_not_found' })]);
  });

  it('writes a file from its body, and sends back a file of files/out with worker_get', async () => {
    await prepare();
    const body = Buffer.from('hello');
    const put = await upload('b', 'file', body, 'workers/w1/files/in/notes/a.txt');
    expect(eventsOf(put.out)).toEqual([{ event: 'stored', sha256: sha256(body) }]);
    expect(readFileSync(join(filesDir('in'), 'notes', 'a.txt'), 'utf8')).toBe('hello');

    mkdirSync(join(filesDir('out'), 'notes'), { recursive: true });
    writeFileSync(join(filesDir('out'), 'notes', 'a.txt'), body);
    const get = await serve('b', line({ op: 'worker_get', worker_id: WORKER_ID, kind: 'file', path: 'workers/w1/files/out/notes/a.txt' }));
    const newline = get.out.indexOf(0x0a);
    expect(JSON.parse(get.out.subarray(0, newline).toString('utf8'))).toEqual({ event: 'file', size: 5, sha256: sha256(body) });
    expect(get.out.subarray(newline + 1).toString('utf8')).toBe('hello');
  });

  it('refuses a body whose sha256 does not match and writes nothing', async () => {
    await prepare();
    const body = Buffer.from('hello');
    const request = { op: 'worker_put', worker_id: WORKER_ID, kind: 'file', path: 'workers/w1/files/in/a.txt', size: body.length, sha256: sha256('other') };
    const { out } = await serve('b', Buffer.concat([Buffer.from(line(request)), body]));
    expect(eventsOf(out)).toEqual([expect.objectContaining({ event: 'error', code: 'hash_mismatch' })]);
    expect(existsSync(join(filesDir('in'), 'a.txt'))).toBe(false);
    expect(stagedFiles()).toEqual([]);
  });

  it('refuses a path that leaves files/in and writes nothing outside it', async () => {
    await prepare();
    const { out } = await upload('b', 'file', Buffer.from('x'), 'workers/w1/files/in/../../../escape.txt');
    expect(eventsOf(out)).toEqual([expect.objectContaining({ event: 'error', code: 'bad_request' })]);
    expect(existsSync(join(filesDir('in'), '..', '..', '..', 'escape.txt'))).toBe(false);
    expect(stagedFiles()).toEqual([]);
  });

  it('refuses a body that ends before its size, and keeps no staged bytes', async () => {
    await prepare();
    const request = { op: 'worker_put', worker_id: WORKER_ID, kind: 'file', path: 'workers/w1/files/in/partial.bin', size: 10, sha256: sha256('0123456789') };
    const { out } = await serve('b', Buffer.concat([Buffer.from(line(request)), Buffer.from('hi')]));
    expect(eventsOf(out)).toEqual([expect.objectContaining({ event: 'error', code: 'bad_request' })]);
    expect(existsSync(join(filesDir('in'), 'partial.bin'))).toBe(false);
    expect(stagedFiles()).toEqual([]);
  });

  it('refuses a file over the limit before it takes a body', async () => {
    await prepare();
    const request = { op: 'worker_put', worker_id: WORKER_ID, kind: 'file', path: 'workers/w1/files/in/a.bin', size: FILE_LIMIT + 1, sha256: sha256('') };
    const { out } = await serve('b', line(request));
    expect(eventsOf(out)).toEqual([expect.objectContaining({ event: 'error', code: 'file_too_large' })]);
  });

  it('moves a 10 MiB file in and out with the same sha256', async () => {
    await prepare();
    const big = Buffer.alloc(TEN_MIB, 0xff);
    const put = await upload('b', 'file', big, 'workers/w1/files/in/big.bin');
    expect(eventsOf(put.out)).toEqual([{ event: 'stored', sha256: sha256(big) }]);
    expect(sha256(readFileSync(join(filesDir('in'), 'big.bin')))).toBe(sha256(big));

    writeFileSync(join(filesDir('out'), 'big.bin'), big);
    const get = await serve('b', line({ op: 'worker_get', worker_id: WORKER_ID, kind: 'file', path: 'workers/w1/files/out/big.bin' }));
    const newline = get.out.indexOf(0x0a);
    expect(JSON.parse(get.out.subarray(0, newline).toString('utf8'))).toEqual({ event: 'file', size: TEN_MIB, sha256: sha256(big) });
    expect(sha256(get.out.subarray(newline + 1))).toBe(sha256(big));
  }, 30_000);

  it('answers a missing file with missing', async () => {
    await prepare();
    const { out } = await serve('b', line({ op: 'worker_get', worker_id: WORKER_ID, kind: 'file', path: 'workers/w1/files/out/missing.txt' }));
    expect(eventsOf(out)).toEqual([{ event: 'file', size: 0, sha256: null, missing: true }]);
  });

  it('takes a bundle of the leader before prepare, and prepares the worker on its commits', async () => {
    const leader = join(root, 'leader');
    git(root, ['clone', '-q', repo, leader]);
    writeFileSync(join(leader, 'work.txt'), 'work\n');
    git(leader, ['add', 'work.txt']);
    git(leader, ['commit', '-q', '-m', 'work']);
    const head = git(leader, ['rev-parse', 'HEAD']).trim();
    const file = join(root, 'leader.bundle');
    git(leader, ['bundle', 'create', file, 'HEAD']);
    const bundle = readFileSync(file);

    const put = await upload('b', 'bundle', bundle);
    expect(eventsOf(put.out)).toEqual([{ event: 'stored', sha256: sha256(bundle) }]);
    expect(existsSync(join(workerDir(), 'in-b.bundle'))).toBe(true);

    const prepared = await serve('b', line({ op: 'worker_prepare', worker_id: WORKER_ID, spec: { ...specFor(), base_commit: head } }));
    expect(eventsOf(prepared.out)).toEqual([expect.objectContaining({ event: 'prepared', worker_id: WORKER_ID })]);
    expect(existsSync(join(workerDir(), 'in-b.bundle'))).toBe(false);

    const state = await serve('b', line({ op: 'worker_state', worker_id: WORKER_ID }));
    expect(eventsOf(state.out)).toEqual([expect.objectContaining({ event: 'state', head })]);
  }, 30_000);
});

describe('worker sync', () => {
  it('refuses a grant without the worker permission', async () => {
    const withoutWorker = await serve('d', line({ op: 'worker_sync', worker_id: WORKER_ID }));
    expect(eventsOf(withoutWorker.out)).toEqual([expect.objectContaining({ event: 'error', code: 'op_not_allowed' })]);
    const noEntry = await serve('e', line({ op: 'worker_sync', worker_id: WORKER_ID }));
    expect(eventsOf(noEntry.out)).toEqual([expect.objectContaining({ event: 'error', code: 'op_not_allowed' })]);
  });

  it('refuses a worker that was never prepared', async () => {
    const { out } = await serve('b', line({ op: 'worker_sync', worker_id: WORKER_ID }));
    expect(eventsOf(out)).toEqual([expect.objectContaining({ event: 'error', code: 'worker_not_found' })]);
  });

  it('refuses a worker of another grant', async () => {
    await prepare('b');
    const { out } = await serve('c', line({ op: 'worker_sync', worker_id: WORKER_ID }));
    expect(eventsOf(out)).toEqual([expect.objectContaining({ event: 'error', code: 'worker_not_found' })]);
  });

  it('takes the first line sent with its request, and ends with stdin without an error', async () => {
    await prepare();
    const body = Buffer.from('the leader brief');
    const { out, code } = await serve('b', line({ op: 'worker_sync', worker_id: WORKER_ID }) + fileLine('workers/w1/inbox.md', body));
    expect(eventsOf(out)).toContainEqual({ event: 'stored', path: 'workers/w1/inbox.md', sha256: sha256(body) });
    expect(eventsOf(out).some((event) => event.event === 'error')).toBe(false);
    expect(code).toBe(0);
    expect(readFileSync(join(teamStateDir(), 'workers', 'w1', 'inbox.md'), 'utf8')).toBe('the leader brief');
  });

  it('keeps the sync going while stdin stays open, and ends when stdin is closed', async () => {
    await prepare();
    const child = spawnRunner('b');
    const chunks: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    child.stdin?.on('error', () => {});
    try {
      child.stdin?.write(line({ op: 'worker_sync', worker_id: WORKER_ID }));
      const body = Buffer.from('second brief');
      child.stdin?.write(fileLine('workers/w1/inbox.md', body));
      const stored = { event: 'stored', path: 'workers/w1/inbox.md', sha256: sha256(body) };
      await outputHolds(chunks, line(stored));
      expect(child.exitCode).toBeNull();
      expect(eventsOf(Buffer.concat(chunks))).toContainEqual(stored);
      child.stdin?.end();
      const [code] = (await once(child, 'close')) as [number | null];
      expect(code).toBe(0);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }, 30_000);

  it('answers capability_unsupported when this install has no build of the worker host', async () => {
    const runner = join(root, 'unbuilt', 'scripts', 'remote-serve.mjs');
    mkdirSync(join(root, 'unbuilt', 'scripts'), { recursive: true });
    copyFileSync(REMOTE_SERVE, runner);
    cpSync(join(import.meta.dirname, '../../scripts/lib'), join(root, 'unbuilt', 'scripts', 'lib'), { recursive: true });
    const { out } = await serve('b', line({ op: 'worker_sync', worker_id: WORKER_ID }), {}, runner);
    expect(eventsOf(out)).toEqual([expect.objectContaining({ event: 'error', code: 'capability_unsupported' })]);
  });
});

describe('worker stop', () => {
  it('keeps a prepared worker', async () => {
    await prepare();
    const keep = await serve('b', line({ op: 'worker_stop', worker_id: WORKER_ID, mode: 'keep' }));
    expect(eventsOf(keep.out)).toEqual([{ event: 'stopped' }]);
    expect(existsSync(join(workerDir(), 'worktree'))).toBe(true);
  });

  it('refuses a mode that is neither keep nor remove', async () => {
    await prepare();
    const { out } = await serve('b', line({ op: 'worker_stop', worker_id: WORKER_ID, mode: 'drop' }));
    expect(eventsOf(out)).toEqual([expect.objectContaining({ event: 'error', code: 'bad_request' })]);
  });

  it('keeps the copy, and names it, when the leader has not fetched its head', async () => {
    await prepare();
    const { out } = await serve('b', line({ op: 'worker_stop', worker_id: WORKER_ID, mode: 'remove' }));
    expect(eventsOf(out)).toEqual([{ event: 'stopped', kept: workerDir(), reason: 'not_fetched' }]);
    expect(existsSync(join(workerDir(), 'worktree'))).toBe(true);
  });

  it('removes the copy when the leader has fetched its head, and then reports missing', async () => {
    await prepare();
    const remove = await serve('b', line({ op: 'worker_stop', worker_id: WORKER_ID, mode: 'remove', fetched_head: base }));
    expect(eventsOf(remove.out)).toEqual([{ event: 'stopped' }]);
    expect(existsSync(workerDir())).toBe(false);
    expect(git(repo, ['branch', '--list', `omc-remote/${WORKER_ID}`]).trim()).toBe('');

    const again = await serve('b', line({ op: 'worker_stop', worker_id: WORKER_ID, mode: 'remove', fetched_head: base }));
    expect(eventsOf(again.out)).toEqual([{ event: 'stopped', missing: true }]);
  });

  it('succeeds with missing for an unknown worker', async () => {
    const { out } = await serve('b', line({ op: 'worker_stop', worker_id: WORKER_ID, mode: 'keep' }));
    expect(eventsOf(out)).toEqual([{ event: 'stopped', missing: true }]);
  });
});

describe('worker probe', () => {
  it.skipIf(!TMUX_AVAILABLE)('refuses a workspace that is not on the trusted list', async () => {
    const untrusted = join(root, 'untrusted');
    mkdirSync(untrusted);
    const { out } = await serve('b', line({ op: 'worker_probe', workspace: untrusted, commits: [base], check: CHECK }));
    expect(eventsOf(out)).toEqual([expect.objectContaining({ event: 'error', code: 'workspace_not_trusted' })]);
  });

  it.skipIf(!TMUX_AVAILABLE)('answers the first commit of the list that the repository has', async () => {
    const PATH = fakeAgentPath();
    const commits = ['f'.repeat(40), base];
    const { out } = await serve('b', line({ op: 'worker_probe', workspace: repo, commits, check: CHECK }), { PATH });
    expect(eventsOf(out)).toEqual([expect.objectContaining({ event: 'worker_probe', protocol: 2, base })]);
  });
});

describe('worker start', () => {
  it.skipIf(!TMUX_AVAILABLE)('starts the agent of a prepared worker in its tmux session, and answers with its run', async () => {
    await prepare();
    const PATH = fakeAgentPath();
    const started = await serve('b', line({ op: 'worker_start', worker_id: WORKER_ID, launch_attempt_id: ATTEMPT }), { PATH });
    expect(eventsOf(started.out)).toEqual([expect.objectContaining({ event: 'state', alive: true, run: 1, launch_attempt_id: ATTEMPT })]);
    expect(existsSync(join(workerDir(), 'run.json'))).toBe(true);
  });
});

describe('worker-attach', () => {
  it('needs a terminal, and the grant to have the worker permission', async () => {
    await prepare();
    const attach = await serve('b', '', { SSH_ORIGINAL_COMMAND: `worker-attach ${WORKER_ID}` });
    expect(eventsOf(attach.out)).toEqual([expect.objectContaining({ event: 'error', code: 'pty_required' })]);
    expect(attach.code).toBe(1);

    const denied = await serve('d', '', { SSH_ORIGINAL_COMMAND: `worker-attach ${WORKER_ID}` });
    expect(eventsOf(denied.out)).toEqual([expect.objectContaining({ event: 'error', code: 'op_not_allowed' })]);
  });

  it.skipIf(!SCRIPT_BIN)('exits with an error code when tmux cannot be started to attach', async () => {
    await prepare();
    // The terminal is made by script(1); the runner finds no tmux on its PATH, so the attach cannot start.
    const noTmux = join(root, 'no-tmux');
    mkdirSync(noTmux);
    const runner = [process.execPath, REMOTE_SERVE, '--grant', 'b'].map((text) => `'${text.replaceAll("'", "'\\''")}'`).join(' ');
    const env: Record<string, string | undefined> = {
      ...process.env,
      OMC_HOME: home,
      HOME: root,
      USERPROFILE: root,
      TMUX_TMPDIR: tmuxDir,
      SSH_ORIGINAL_COMMAND: `worker-attach ${WORKER_ID}`,
      PATH: noTmux,
    };
    const attach = spawnSync(SCRIPT_BIN, ['-q', '-e', '-c', runner, '/dev/null'], { env, encoding: 'utf8', timeout: 30_000 });
    expect(attach.stdout).toContain('"code":"attach_failed"');
    expect(attach.status).toBe(1);
  });

  it('ignores an original command that is not worker-attach', async () => {
    await prepare();
    const { out } = await serve('b', line({ op: 'worker_state', worker_id: WORKER_ID }), { SSH_ORIGINAL_COMMAND: 'ls' });
    expect(eventsOf(out)).toEqual([expect.objectContaining({ event: 'state', alive: false })]);
  });
});
