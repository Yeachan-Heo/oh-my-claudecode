/**
 * Tests of the host end of worker_sync. Each test runs with HOME, USERPROFILE and OMC_HOME set to a temporary directory, and git
 * with no identity of its own. The host looks at its files every TICK_MS; the waits poll the output until it shows the expected line,
 * so no test depends on how fast the machine is.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { PassThrough } from 'stream';
import { TMUX_SOCKET } from '../remote-host-run.js';
import { readDelivered, remoteWorkerDir, withWorkerLock, workerStateRoot } from '../remote-host-store.js';
import { remoteWorkerId } from '../remote-protocol.js';
import { runHostSync, type HostSyncDeps, type HostSyncEnd } from '../remote-host-sync.js';
import { sha256Of } from '../remote-files.js';
import { encodeLine, encodeParts, type WireLine } from '../remote-sync-wire.js';
import { currentStrictProcessStartIdentity } from '../team-owner-epoch.js';

const runState = vi.hoisted(() => ({ reads: 0 }));

const rmdirFault = vi.hoisted(() => ({ code: undefined as string | undefined }));

// Makes rmdir fail with the code the test sets, as a folder that another process has just filled or locked would.
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    rmdirSync: ((...args: Parameters<typeof actual.rmdirSync>) => {
      if (rmdirFault.code !== undefined) throw Object.assign(new Error(`${rmdirFault.code}: rmdir refused`), { code: rmdirFault.code });
      return actual.rmdirSync(...args);
    }) as typeof actual.rmdirSync,
  };
});

// Counts the reads of the git state: each read runs git in the worktree.
vi.mock('../remote-host-run.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../remote-host-run.js')>();
  return {
    ...actual,
    workerState: (...args: Parameters<typeof actual.workerState>) => {
      runState.reads += 1;
      return actual.workerState(...args);
    },
  };
});

const GRANT = 'grant-a';
const TEAM = 'team-a';
const WORKER = 'worker-1';
const OTHER_WORKER = 'worker-2';
const TICK_MS = 10;
const STATE_MS = 60_000;
const WAIT_MS = 5_000;
const ERROR_MAX_CHARS = 2000;
const LONG_OUTPUT_BYTES = 100 * 1024;
const REAL_TMUX = process.platform !== 'win32' && spawnSync('tmux', ['-V']).status === 0;

/** Whether this system lets the test create a link: Windows does not without a privilege. */
function canCreateLinks(): boolean {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-link-probe-')));
  try {
    symlinkSync(dir, join(dir, 'link'));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const LINKS = canCreateLinks();
const MESSAGE_ID = '6f1e2c9a-5b3d-4e8f-9a7b-2c4d6e8f0a1b';
const OTHER_MESSAGE_ID = '0b9c1d2e-3f40-4a5b-8c6d-7e8f90a1b2c3';
const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'OMC_HOME',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
  'TMUX_TMPDIR',
] as const;

type Line = Record<string, unknown>;

interface Connection {
  done: Promise<HostSyncEnd>;
  send(line: WireLine): void;
  close(): void;
  lines(): Line[];
}

interface Prepared {
  id: string;
  dir: string;
  stateRoot: string;
  worktree: string;
}

let root: string;
let connections: Connection[];
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-remote-host-sync-')));
  connections = [];
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.OMC_HOME = root;
  process.env.GIT_CONFIG_GLOBAL = join(root, 'gitconfig');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  writeFileSync(join(root, 'gitconfig'), '[user]\n\tuseConfigOnly = true\n');
  writeFileSync(join(root, 'remote-grants.json'), JSON.stringify({ [GRANT]: { ops: ['worker'] } }));
});

afterEach(() => {
  for (const connection of connections) connection.close();
  for (const key of ENV_KEYS) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
  rmSync(root, { recursive: true, force: true });
});

/** The id and directories of a worker, as worker_prepare leaves them: the outbox, the replies and a stored spec. */
function prepare(): Prepared {
  const id = remoteWorkerId(TEAM, WORKER, 'instance-1');
  const dir = remoteWorkerDir(id);
  for (const sub of ['outbox', 'replies']) mkdirSync(join(dir, sub), { recursive: true });
  writeFileSync(join(dir, 'spec.json'), JSON.stringify({
    grant: GRANT,
    repo: join(root, 'repo'),
    team: TEAM,
    worker: WORKER,
    agent: 'claude',
    model: null,
    effort: null,
    role: null,
    base_commit: 'base',
    digest: 'digest-1',
  }));
  return { id, dir, stateRoot: workerStateRoot(id, TEAM), worktree: join(dir, 'worktree') };
}

/** Opens one connection to the host of the worker. Its output is read as lines. */
function connect(id: string, deps?: HostSyncDeps): Connection {
  const input = new PassThrough();
  let text = '';
  const output = {
    write(chunk: string): boolean {
      text += chunk;
      return true;
    },
  };
  const done = runHostSync({ grant: GRANT, worker_id: id, input, output, tickMs: TICK_MS, stateMs: STATE_MS }, deps);
  done.catch(() => undefined);
  const connection: Connection = {
    done,
    send: (line) => {
      input.write(encodeLine(line));
    },
    close: () => {
      input.end();
    },
    lines: () => text.split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Line),
  };
  connections.push(connection);
  return connection;
}

async function waitUntil(check: () => boolean): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('the condition was not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function pause(ticks: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ticks * TICK_MS));
}

function linesOf(connection: Connection, event: string): Line[] {
  return connection.lines().filter((line) => line.event === event);
}

/** The error of each state line that carries one, in the order the lines were sent. */
function errorsOf(connection: Connection): string[] {
  return linesOf(connection, 'state').flatMap((line) => (typeof line.error === 'string' ? [line.error] : []));
}

function fileLinesAt(connection: Connection, path: string): Line[] {
  return linesOf(connection, 'file').filter((line) => line.path === path);
}

function storedLines(connection: Connection): Line[] {
  return linesOf(connection, 'stored');
}

function bytesOf(line: Line): Buffer {
  return Buffer.from(String(line.data), 'base64');
}

/** Sends a file of the leader in its parts. Returns the sha256 of the bytes. */
function sendFile(connection: Connection, path: string, bytes: Buffer): string {
  const sha256 = sha256Of(bytes);
  for (const fields of encodeParts(bytes)) connection.send({ event: 'file', path, sha256, ...fields });
  return sha256;
}

function sendReply(connection: Connection, id: string, answer: unknown): void {
  for (const fields of encodeParts(Buffer.from(JSON.stringify(answer), 'utf8'))) {
    connection.send({ event: 'reply', id, ...fields });
  }
}

/**
 * Writes the run record of the worker: alive when the pid of this test process is the agent, dead when its identity is another one.
 * The record carries `started` only when the agent has received its command.
 */
function writeAgentRun(dir: string, alive: boolean, started = false, run = 1, launchAttemptId = 'attempt-1'): void {
  const own = currentStrictProcessStartIdentity(process.pid);
  if (own === null) throw new Error('this process has no start identity');
  const identity = alive ? own : own.replace(/\d$/, (digit) => (digit === '1' ? '2' : '1'));
  writeFileSync(join(dir, 'run.json'), JSON.stringify({
    pid: process.pid,
    start_identity: identity,
    run,
    launch_attempt_id: launchAttemptId,
    started_at: new Date().toISOString(),
    ...(started ? { started: true } : {}),
  }));
}

/** Creates a git repository on the base commit at the worktree, with the identity this test gives it. */
function initRepo(worktree: string): string {
  mkdirSync(worktree, { recursive: true });
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'omc-test',
    GIT_AUTHOR_EMAIL: 'omc-test@example.invalid',
    GIT_COMMITTER_NAME: 'omc-test',
    GIT_COMMITTER_EMAIL: 'omc-test@example.invalid',
  };
  execFileSync('git', ['init', '-q'], { cwd: worktree, env });
  execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-q', '-m', 'base'], { cwd: worktree, env });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktree, encoding: 'utf8', env }).trim();
}

/** Writes a git hook of the worktree. Git runs it on each commit of the worktree, before the commit is made. */
function writeHook(worktree: string, name: string, body: string): void {
  writeFileSync(join(worktree, '.git', 'hooks', name), `#!/bin/sh\n${body}`, { mode: 0o755 });
}

function setCommitIdentity(): void {
  process.env.GIT_AUTHOR_NAME = 'omc-test';
  process.env.GIT_AUTHOR_EMAIL = 'omc-test@example.invalid';
  process.env.GIT_COMMITTER_NAME = 'omc-test';
  process.env.GIT_COMMITTER_EMAIL = 'omc-test@example.invalid';
}

function writeWorkerFile(stateRoot: string, name: string, content: string | Buffer): string {
  const path = join(stateRoot, 'workers', WORKER, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

describe('connections', () => {
  it('ends an older connection when a newer one starts, and writes nothing more for it', async () => {
    const { id } = prepare();
    const first = connect(id);
    await waitUntil(() => linesOf(first, 'state').length > 0);

    const second = connect(id);
    expect(await first.done).toBe('superseded');
    const written = first.lines();
    expect(written[written.length - 1]).toEqual({ event: 'superseded' });

    await pause(5);
    expect(first.lines()).toHaveLength(written.length);
    second.close();
  });

  it('sends a file again after a broken connection, and not after the leader stores it', async () => {
    const { id, stateRoot } = prepare();
    const path = `workers/${WORKER}/heartbeat.json`;
    const bytes = Buffer.from('{"beat":1}\n');
    writeWorkerFile(stateRoot, 'heartbeat.json', bytes);

    const first = connect(id);
    await waitUntil(() => fileLinesAt(first, path).length > 0);
    first.close();
    expect(await first.done).toBe('input_ended');

    const second = connect(id);
    await waitUntil(() => fileLinesAt(second, path).length > 0);
    second.send({ event: 'stored', path, sha256: sha256Of(bytes) });
    await waitUntil(() => readDelivered(id)[path] !== undefined);
    second.close();
    expect(await second.done).toBe('input_ended');

    const third = connect(id);
    await waitUntil(() => linesOf(third, 'state').length > 0);
    expect(fileLinesAt(third, path)).toEqual([]);
  });

  it('sends the outbox entries in order, and writes the reply of the leader for its entry', async () => {
    const { id, dir } = prepare();
    const input = { team_name: TEAM };
    writeFileSync(join(dir, 'outbox', `000000000001-${MESSAGE_ID}.json`), JSON.stringify({
      seq: 1,
      id: MESSAGE_ID,
      op: 'read-config',
      input,
      digest: 'digest-1',
    }));

    const conn = connect(id);
    await waitUntil(() => linesOf(conn, 'api').length === 1);
    const api = linesOf(conn, 'api')[0];
    expect(api).toMatchObject({ seq: 1, id: MESSAGE_ID, op: 'read-config', part: 0, parts: 1 });
    expect(JSON.parse(bytesOf(api).toString('utf8'))).toEqual(input);

    const answer = { ok: true, operation: 'read-config', data: { name: TEAM } };
    sendReply(conn, MESSAGE_ID, answer);
    await waitUntil(() => linesOf(conn, 'replied').some((line) => line.id === MESSAGE_ID));
    expect(JSON.parse(readFileSync(join(dir, 'replies', `${MESSAGE_ID}.json`), 'utf8'))).toEqual(answer);
    conn.close();
  });

  it('confirms a reply for an entry that is gone without writing a reply file', async () => {
    const { id, dir } = prepare();
    const conn = connect(id);
    sendReply(conn, OTHER_MESSAGE_ID, { ok: true, operation: 'read-config', data: {} });
    await waitUntil(() => linesOf(conn, 'replied').some((line) => line.id === OTHER_MESSAGE_ID));
    expect(existsSync(join(dir, 'replies', `${OTHER_MESSAGE_ID}.json`))).toBe(false);
    conn.close();
  });

  it('adds started to the state line once the run record carries it', async () => {
    const { id, dir } = prepare();
    writeAgentRun(dir, true);

    const conn = connect(id);
    await waitUntil(() => linesOf(conn, 'state').length > 0);
    expect(linesOf(conn, 'state')[0]).not.toHaveProperty('started');

    writeAgentRun(dir, true, true);
    await waitUntil(() => linesOf(conn, 'state').some((line) => line.started === true));
    expect(linesOf(conn, 'state').pop()).toMatchObject({ alive: true, started: true });
    conn.close();
  });

  it('sends one state line while the state does not change', async () => {
    const { id, dir } = prepare();
    writeAgentRun(dir, true);

    const conn = connect(id);
    await waitUntil(() => linesOf(conn, 'state').length > 0);
    await pause(10);
    expect(linesOf(conn, 'state')).toHaveLength(1);
    conn.close();
  });

  it('sends started in the first state line of a new connection to a started agent', async () => {
    const { id, dir } = prepare();
    writeAgentRun(dir, true, true);

    const conn = connect(id);
    await waitUntil(() => linesOf(conn, 'state').length > 0);
    expect(linesOf(conn, 'state')[0]).toMatchObject({ alive: true, started: true });
    conn.close();
  });

  it('types the nudge into the agent session without control characters, cut to 200 characters', async () => {
    const { id } = prepare();
    const sent: Array<{ workerId: string; text: string }> = [];
    const conn = connect(id, {
      sendKeys: (workerId, text) => {
        sent.push({ workerId, text });
      },
    });
    conn.send({ event: 'nudge', text: `wake\u0007 up\n${'x'.repeat(300)}` });
    await waitUntil(() => sent.length === 1);
    expect(sent[0]).toEqual({ workerId: id, text: `wake up${'x'.repeat(300)}`.slice(0, 200) });
    conn.close();
  });
});

describe('leader files', () => {
  it('stores a file of this worker under its path and confirms it', async () => {
    const { id, stateRoot } = prepare();
    const conn = connect(id);
    const path = `workers/${WORKER}/inbox.md`;
    sendFile(conn, path, Buffer.from('hello\n'));
    await waitUntil(() => storedLines(conn).length === 1);
    expect(storedLines(conn)[0]).not.toHaveProperty('rejected');
    expect(readFileSync(join(stateRoot, path), 'utf8')).toBe('hello\n');
    conn.close();
  });

  it('refuses a path outside the paths of this worker, and writes nothing for it', async () => {
    const { id, stateRoot } = prepare();
    const conn = connect(id);
    sendFile(conn, 'tasks/../../x', Buffer.from('x'));
    sendFile(conn, `workers/${OTHER_WORKER}/inbox.md`, Buffer.from('y'));
    await waitUntil(() => storedLines(conn).length === 2);
    expect(storedLines(conn).map((line) => line.rejected !== undefined)).toEqual([true, true]);
    expect(existsSync(join(stateRoot, '..', 'x'))).toBe(false);
    expect(existsSync(join(stateRoot, 'workers', OTHER_WORKER, 'inbox.md'))).toBe(false);
    conn.close();
  });

  it('writes a first-sync file only when the host has none, and does not send it back', async () => {
    const { id, stateRoot } = prepare();
    writeWorkerFile(stateRoot, 'heartbeat.json', '{"host":true}\n');
    const conn = connect(id);
    await waitUntil(() => linesOf(conn, 'state').length > 0);

    const ready = `workers/${WORKER}/.ready`;
    sendFile(conn, ready, Buffer.from(''));
    sendFile(conn, `workers/${WORKER}/heartbeat.json`, Buffer.from('{"leader":true}\n'));
    await waitUntil(() => storedLines(conn).length === 2);

    expect(storedLines(conn).map((line) => line.rejected !== undefined)).toEqual([false, true]);
    expect(readFileSync(join(stateRoot, 'workers', WORKER, 'heartbeat.json'), 'utf8')).toBe('{"host":true}\n');
    expect(readDelivered(id)[ready]).toEqual({ sha256: sha256Of(Buffer.from('')) });

    await pause(10);
    expect(fileLinesAt(conn, ready)).toEqual([]);
    conn.close();
  });

  it('refuses a path that climbs out of files/in, and writes nothing outside the worker', async () => {
    const { id, stateRoot } = prepare();
    const conn = connect(id);
    sendFile(conn, `workers/${WORKER}/files/in/../../../x`, Buffer.from('x'));
    await waitUntil(() => storedLines(conn).length === 1);
    expect(storedLines(conn)[0]).toHaveProperty('rejected');
    expect(existsSync(join(stateRoot, 'workers', 'x'))).toBe(false);
    expect(existsSync(join(stateRoot, 'workers', WORKER, 'x'))).toBe(false);
    conn.close();
  });

  it('removes a file in files/in when the leader reports it gone, and refuses gone for any other path', async () => {
    const { id, stateRoot } = prepare();
    const inbox = `workers/${WORKER}/files/in/a.txt`;
    const other = `workers/${OTHER_WORKER}/files/in/b.txt`;
    const status = `workers/${WORKER}/status.json`;
    writeWorkerFile(stateRoot, 'status.json', '{"state":"working"}\n');
    mkdirSync(dirname(join(stateRoot, other)), { recursive: true });
    writeFileSync(join(stateRoot, other), 'b');

    const conn = connect(id);
    sendFile(conn, inbox, Buffer.from('a'));
    await waitUntil(() => storedLines(conn).length === 1);
    expect(readFileSync(join(stateRoot, inbox), 'utf8')).toBe('a');

    conn.send({ event: 'gone', path: inbox });
    conn.send({ event: 'gone', path: other });
    conn.send({ event: 'gone', path: status });
    await waitUntil(() => storedLines(conn).length === 4);
    expect(storedLines(conn).map((line) => line.rejected !== undefined)).toEqual([false, false, true, true]);
    expect(existsSync(join(stateRoot, inbox))).toBe(false);
    expect(readFileSync(join(stateRoot, other), 'utf8')).toBe('b');
    expect(readFileSync(join(stateRoot, status), 'utf8')).toBe('{"state":"working"}\n');
    conn.close();
  });

  it.skipIf(!LINKS)('does not remove a folder of files/out that a gone file reaches through a link in files/in, and refuses that gone', async () => {
    const { id, stateRoot } = prepare();
    const base = join(stateRoot, 'workers', WORKER, 'files');
    mkdirSync(join(base, 'in'), { recursive: true });
    mkdirSync(join(base, 'out', 'sub'), { recursive: true });
    symlinkSync('../out', join(base, 'in', 'link'));
    const conn = connect(id);

    conn.send({ event: 'gone', path: `workers/${WORKER}/files/in/link/sub/x` });
    await waitUntil(() => storedLines(conn).length === 1);
    expect(storedLines(conn)[0].rejected).toEqual(expect.any(String));
    expect(existsSync(join(base, 'out', 'sub'))).toBe(true);
    conn.close();
  });

  it.skipIf(!LINKS)('refuses a leader file written through a link in files/in, and writes nothing into files/out', async () => {
    const { id, stateRoot } = prepare();
    const base = join(stateRoot, 'workers', WORKER, 'files');
    mkdirSync(join(base, 'in'), { recursive: true });
    mkdirSync(join(base, 'out'), { recursive: true });
    symlinkSync('../out', join(base, 'in', 'link'));
    const conn = connect(id);

    sendFile(conn, `workers/${WORKER}/files/in/link/x.txt`, Buffer.from('x'));
    await waitUntil(() => storedLines(conn).length === 1);
    expect(storedLines(conn)[0].rejected).toEqual(expect.any(String));
    expect(existsSync(join(base, 'out', 'x.txt'))).toBe(false);
    conn.close();
  });

  it.skipIf(!LINKS)('refuses a gone file that reaches a file of files/out through a link in files/in, and keeps that file', async () => {
    const { id, stateRoot } = prepare();
    const base = join(stateRoot, 'workers', WORKER, 'files');
    mkdirSync(join(base, 'in'), { recursive: true });
    mkdirSync(join(base, 'out'), { recursive: true });
    writeFileSync(join(base, 'out', 'x.txt'), 'x');
    symlinkSync('../out', join(base, 'in', 'link'));
    const conn = connect(id);

    conn.send({ event: 'gone', path: `workers/${WORKER}/files/in/link/x.txt` });
    await waitUntil(() => storedLines(conn).length === 1);
    expect(storedLines(conn)[0].rejected).toEqual(expect.any(String));
    expect(readFileSync(join(base, 'out', 'x.txt'), 'utf8')).toBe('x');
    conn.close();
  });

  it.each(['ENOTEMPTY', 'EPERM', 'EBUSY', 'EACCES'])('stores a gone file without a refusal when rmdir fails with %s, and keeps the connection', async (code) => {
    const { id, stateRoot } = prepare();
    const inbox = `workers/${WORKER}/files/in/d/x.txt`;
    const conn = connect(id);
    sendFile(conn, inbox, Buffer.from('x'));
    await waitUntil(() => storedLines(conn).length === 1);

    rmdirFault.code = code;
    try {
      conn.send({ event: 'gone', path: inbox });
      await waitUntil(() => storedLines(conn).length === 2);
    } finally {
      rmdirFault.code = undefined;
    }
    expect(storedLines(conn)[1]).toEqual({ event: 'stored', path: inbox });
    expect(existsSync(join(stateRoot, inbox))).toBe(false);
    expect(existsSync(join(stateRoot, 'workers', WORKER, 'files', 'in', 'd'))).toBe(true);

    sendFile(conn, `workers/${WORKER}/files/in/after.txt`, Buffer.from('after'));
    await waitUntil(() => storedLines(conn).length === 3);
    expect(storedLines(conn)[2].rejected).toBeUndefined();
    conn.close();
  });
});

/** Whether the file system of a directory finds a name under another letter case, as the default macOS and Windows file systems do. */
function ignoresLetterCase(directory: string): boolean {
  const probe = join(directory, 'LetterCase.probe');
  writeFileSync(probe, '');
  try {
    return existsSync(join(directory, 'lettercase.probe'));
  } finally {
    rmSync(probe, { force: true });
  }
}

describe('leader file names', () => {
  it('refuses a leader file under another letter case of a file the host holds, and keeps the host file where the system ignores case', async () => {
    const { id, stateRoot } = prepare();
    const dir = join(stateRoot, 'workers', WORKER, 'files', 'in');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'a.txt'), 'kept');
    const folded = ignoresLetterCase(dir);
    const upper = `workers/${WORKER}/files/in/A.txt`;
    const conn = connect(id);

    sendFile(conn, upper, Buffer.from('new'));
    await waitUntil(() => storedLines(conn).length === 1);
    conn.send({ event: 'gone', path: upper });
    await waitUntil(() => storedLines(conn).length === 2);

    const refusal = 'the host holds this file under another form of its name: a.txt';
    expect(storedLines(conn).map((line) => line.rejected)).toEqual(folded ? [refusal, refusal] : [undefined, undefined]);
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('kept');
    conn.close();
  });

  it('refuses a leader file under a folder the host holds only under another letter case, and keeps the host file where the system ignores case', async () => {
    const { id, stateRoot } = prepare();
    const dir = join(stateRoot, 'workers', WORKER, 'files', 'in');
    mkdirSync(join(dir, 'dir'), { recursive: true });
    writeFileSync(join(dir, 'dir', 'x'), 'kept');
    const folded = ignoresLetterCase(dir);
    const conn = connect(id);

    sendFile(conn, `workers/${WORKER}/files/in/Dir/x`, Buffer.from('new'));
    await waitUntil(() => storedLines(conn).length === 1);

    const refusal = 'the host holds this file under another form of its name: dir';
    expect(storedLines(conn).map((line) => line.rejected)).toEqual([folded ? refusal : undefined]);
    expect(readFileSync(join(dir, 'dir', 'x'), 'utf8')).toBe('kept');
    conn.close();
  });

  it('stores a folder the leader renamed only in letter case, once the old folder is gone and the folders it leaves empty are removed', async () => {
    const { id, stateRoot } = prepare();
    const dir = join(stateRoot, 'workers', WORKER, 'files', 'in');
    const conn = connect(id);

    sendFile(conn, `workers/${WORKER}/files/in/dir/x`, Buffer.from('old'));
    await waitUntil(() => storedLines(conn).length === 1);
    conn.send({ event: 'gone', path: `workers/${WORKER}/files/in/dir/x` });
    await waitUntil(() => storedLines(conn).length === 2);
    sendFile(conn, `workers/${WORKER}/files/in/Dir/x`, Buffer.from('new'));
    await waitUntil(() => storedLines(conn).length === 3);

    expect(storedLines(conn).map((line) => line.rejected)).toEqual([undefined, undefined, undefined]);
    expect(readdirSync(dir)).toEqual(['Dir']);
    expect(readFileSync(join(dir, 'Dir', 'x'), 'utf8')).toBe('new');
    conn.close();
  });
});

describe('worker files', () => {
  it('sends the files of the worker, and an output file as out, and records the version that is stored', async () => {
    const { id, dir, stateRoot } = prepare();
    writeAgentRun(dir, true);
    const status = writeWorkerFile(stateRoot, 'status.json', '{"state":"working"}\n');
    const report = join(stateRoot, 'workers', WORKER, 'files', 'out', 'report.txt');
    mkdirSync(dirname(report), { recursive: true });
    writeFileSync(report, 'report');

    const conn = connect(id);
    const statusPath = `workers/${WORKER}/status.json`;
    const reportPath = `workers/${WORKER}/files/out/report.txt`;
    await waitUntil(() => fileLinesAt(conn, statusPath).length > 0 && linesOf(conn, 'out').length > 0);
    expect(linesOf(conn, 'out')[0]).toEqual({ event: 'out', path: reportPath, size: 6, sha256: sha256Of('report') });
    expect(bytesOf(fileLinesAt(conn, statusPath)[0])).toEqual(readFileSync(status));

    conn.send({ event: 'stored', path: statusPath, sha256: sha256Of('{"state":"working"}\n') });
    conn.send({ event: 'stored', path: reportPath, sha256: sha256Of('report') });
    await waitUntil(() => readDelivered(id)[reportPath] !== undefined && readDelivered(id)[statusPath] !== undefined);
    expect(readDelivered(id)[reportPath]).toEqual({ sha256: sha256Of('report') });
    conn.close();
  });

  it('sends the state of a new launch attempt before the files of its run', async () => {
    const { id, dir, stateRoot } = prepare();
    writeAgentRun(dir, true, false, 2, 'attempt-2');
    const statusPath = `workers/${WORKER}/status.json`;
    writeWorkerFile(stateRoot, 'status.json', '{"state":"starting","launch_attempt_id":"attempt-2"}\n');

    const conn = connect(id);
    await waitUntil(() => fileLinesAt(conn, statusPath).length > 0
      && linesOf(conn, 'state').some((line) => line.launch_attempt_id === 'attempt-2'));
    const lines = conn.lines();
    const state = lines.findIndex((line) => line.event === 'state' && line.launch_attempt_id === 'attempt-2');
    const sent = lines.findIndex((line) => line.event === 'file' && line.path === statusPath);
    expect(state).toBeGreaterThanOrEqual(0);
    expect(sent).toBeGreaterThan(state);
    conn.close();
  });

  it('names a new launch attempt before its file when run.json changes after the tick has read it', async () => {
    const { id, dir, stateRoot } = prepare();
    writeAgentRun(dir, true, false, 1, 'attempt-1');
    writeFileSync(join(dir, 'outbox', `000000000001-${MESSAGE_ID}.json`), JSON.stringify({
      seq: 1,
      id: MESSAGE_ID,
      op: 'read-config',
      input: { team_name: TEAM },
      digest: 'digest-1',
    }));
    const statusPath = `workers/${WORKER}/status.json`;
    const input = new PassThrough();
    const lines: Line[] = [];
    let swapped = false;
    const output = {
      write(chunk: string): boolean {
        for (const text of chunk.split('\n').filter((line) => line !== '')) lines.push(JSON.parse(text) as Line);
        if (!swapped && lines.some((line) => line.event === 'api')) {
          // The agent starts its second attempt after this tick has read run.json, before its files are scanned.
          swapped = true;
          writeAgentRun(dir, true, false, 2, 'attempt-2');
          writeWorkerFile(stateRoot, 'status.json', '{"state":"starting","launch_attempt_id":"attempt-2"}\n');
        }
        return true;
      },
    };
    const done = runHostSync({ grant: GRANT, worker_id: id, input, output, tickMs: TICK_MS, stateMs: STATE_MS });
    try {
      await waitUntil(() => lines.some((line) => line.event === 'file' && line.path === statusPath));
      const state = lines.findIndex((line) => line.event === 'state' && line.launch_attempt_id === 'attempt-2');
      const sent = lines.findIndex((line) => line.event === 'file' && line.path === statusPath);
      expect(state).toBeGreaterThanOrEqual(0);
      expect(sent).toBeGreaterThan(state);
    } finally {
      input.end();
      await done;
    }
  });

  it('defers a file while run.json cannot be read, and sends it after the state of the launch attempt it names', async () => {
    const { id, dir, stateRoot } = prepare();
    writeAgentRun(dir, true, false, 1, 'attempt-1');
    writeFileSync(join(dir, 'outbox', `000000000001-${MESSAGE_ID}.json`), JSON.stringify({
      seq: 1,
      id: MESSAGE_ID,
      op: 'read-config',
      input: { team_name: TEAM },
      digest: 'digest-1',
    }));
    const statusPath = `workers/${WORKER}/status.json`;
    const reportPath = `workers/${WORKER}/files/out/report.txt`;
    writeWorkerFile(stateRoot, 'files/out/report.txt', 'report');
    const runPath = join(dir, 'run.json');
    const input = new PassThrough();
    const lines: Line[] = [];
    let broke = false;
    const output = {
      write(chunk: string): boolean {
        for (const text of chunk.split('\n').filter((line) => line !== '')) lines.push(JSON.parse(text) as Line);
        if (!broke && lines.some((line) => line.event === 'api')) {
          // In this tick run.json cannot be read (a read error, not a missing file), and the second attempt has written its status file.
          broke = true;
          rmSync(runPath);
          mkdirSync(runPath);
          writeWorkerFile(stateRoot, 'status.json', '{"state":"starting","launch_attempt_id":"attempt-2"}\n');
          // run.json is readable again once this tick ends, before any timer starts the next tick.
          process.nextTick(() => {
            rmSync(runPath, { recursive: true });
            writeAgentRun(dir, true, false, 2, 'attempt-2');
          });
        }
        return true;
      },
    };
    const done = runHostSync({ grant: GRANT, worker_id: id, input, output, tickMs: TICK_MS, stateMs: STATE_MS });
    try {
      await waitUntil(() => lines.some((line) => line.event === 'state' && line.launch_attempt_id === 'attempt-2'));
      await waitUntil(() => lines.some((line) => line.event === 'file' && line.path === statusPath));
      await waitUntil(() => lines.some((line) => line.event === 'out' && line.path === reportPath));
      const state = lines.findIndex((line) => line.event === 'state' && line.launch_attempt_id === 'attempt-2');
      const sent = lines.findIndex((line) => line.event === 'file' && line.path === statusPath);
      const out = lines.findIndex((line) => line.event === 'out' && line.path === reportPath);
      expect(sent).toBeGreaterThan(state);
      expect(out).toBeGreaterThan(state);
    } finally {
      input.end();
      await done;
    }
  });

  it('reads the git state once for the files of one tick, and not once per file', async () => {
    const { id, dir, stateRoot } = prepare();
    writeAgentRun(dir, true);
    const names = ['status.json', 'heartbeat.json', 'shutdown-ack.json', 'files/out/a.txt', 'files/out/b.txt'];
    for (const name of names) writeWorkerFile(stateRoot, name, name);
    const input = new PassThrough();
    const reads: number[] = [];
    const output = {
      write(chunk: string): boolean {
        for (const text of chunk.split('\n').filter((line) => line !== '')) {
          const line = JSON.parse(text) as Line;
          if (line.event === 'file' || line.event === 'out') reads.push(runState.reads);
        }
        return true;
      },
    };
    const done = runHostSync({ grant: GRANT, worker_id: id, input, output, tickMs: TICK_MS, stateMs: STATE_MS });
    try {
      await waitUntil(() => reads.length === names.length);
      // The files go out in one tick, so no git state is read between the first and the last of them.
      expect(reads[names.length - 1] - reads[0]).toBe(0);
    } finally {
      input.end();
      await done;
    }
  });

  it('waits for the worker lock before it records a stored file, and sends the next line only after the record', async () => {
    const { id, stateRoot } = prepare();
    const path = `workers/${WORKER}/status.json`;
    const bytes = '{"state":"working"}\n';
    writeWorkerFile(stateRoot, 'status.json', bytes);
    const sent: Array<{ workerId: string; text: string }> = [];
    const conn = connect(id, {
      sendKeys: (workerId, text) => {
        sent.push({ workerId, text });
      },
    });
    await waitUntil(() => fileLinesAt(conn, path).length > 0);

    let entered = false;
    let release: () => void = () => undefined;
    const held = withWorkerLock(id, () => {
      entered = true;
      return new Promise<void>((resolve) => {
        release = () => resolve();
      });
    });
    await waitUntil(() => entered);

    conn.send({ event: 'stored', path, sha256: sha256Of(bytes) });
    conn.send({ event: 'nudge', text: 'wake up' });
    await pause(10);
    expect(readDelivered(id)[path]).toBeUndefined();
    expect(sent).toEqual([]);

    release();
    await held;
    await waitUntil(() => sent.length === 1);
    expect(readDelivered(id)[path]).toEqual({ sha256: sha256Of(bytes) });
    expect(sent).toEqual([{ workerId: id, text: 'wake up' }]);
    conn.close();
  });

  it('refuses a JSON file over its limit and gives the reason in the state', async () => {
    const { id, stateRoot } = prepare();
    const path = `workers/${WORKER}/heartbeat.json`;
    writeWorkerFile(stateRoot, 'heartbeat.json', 'x'.repeat(70 * 1024));
    const conn = connect(id);
    await waitUntil(() => linesOf(conn, 'state').some((line) => typeof line.error === 'string'));
    expect(fileLinesAt(conn, path)).toEqual([]);
    expect(readDelivered(id)[path]).toMatchObject({ rejected: expect.stringContaining('larger than') });
    conn.close();
  });

  it.skipIf(process.platform === 'win32')('refuses a link and gives the reason in the state', async () => {
    const { id, stateRoot } = prepare();
    const path = `workers/${WORKER}/shutdown-ack.json`;
    mkdirSync(join(stateRoot, 'workers', WORKER), { recursive: true });
    symlinkSync(join(root, 'elsewhere.json'), join(stateRoot, path));
    const conn = connect(id);
    await waitUntil(() => linesOf(conn, 'state').some((line) => line.error === `${path}: a link is not sent`));
    expect(fileLinesAt(conn, path)).toEqual([]);
    conn.close();
  });

  it('sends the provider failure as gone once it is removed, and records the removal when it is stored', async () => {
    const { id, stateRoot } = prepare();
    const path = `workers/${WORKER}/provider-failure.json`;
    const failure = writeWorkerFile(stateRoot, 'provider-failure.json', '{"code":"quota"}\n');
    const conn = connect(id);
    await waitUntil(() => fileLinesAt(conn, path).length > 0);
    conn.send({ event: 'stored', path, sha256: sha256Of('{"code":"quota"}\n') });
    await waitUntil(() => readDelivered(id)[path] !== undefined);

    rmSync(failure);
    await waitUntil(() => linesOf(conn, 'gone').length > 0);
    expect(linesOf(conn, 'gone')[0]).toEqual({ event: 'gone', path });
    conn.send({ event: 'stored', path });
    await waitUntil(() => readDelivered(id)[path]?.sha256 === null);
    conn.close();
  });

  it('refuses provider-state.json over its 16 KiB limit', async () => {
    const { id, stateRoot } = prepare();
    writeWorkerFile(stateRoot, 'provider-state.json', 'x'.repeat(20 * 1024));
    const conn = connect(id);
    await waitUntil(() => linesOf(conn, 'state').some((line) => typeof line.error === 'string'));
    expect(readDelivered(id)[`workers/${WORKER}/provider-state.json`]).toMatchObject({
      rejected: expect.stringContaining('larger than 16384 bytes'),
    });
    conn.close();
  });
});

describe('verdicts', () => {
  const verdictPath = `workers/${WORKER}/verdict.json`;
  const verdict = '{"verdict":"approve"}\n';

  it('commits a dirty worktree before it sends the verdict', async () => {
    process.env.GIT_AUTHOR_NAME = 'omc-test';
    process.env.GIT_AUTHOR_EMAIL = 'omc-test@example.invalid';
    process.env.GIT_COMMITTER_NAME = 'omc-test';
    process.env.GIT_COMMITTER_EMAIL = 'omc-test@example.invalid';
    const { id, stateRoot, worktree } = prepare();
    const base = initRepo(worktree);
    writeFileSync(join(worktree, 'a.test.ts'), 'test\n');
    writeWorkerFile(stateRoot, 'verdict.json', verdict);

    const conn = connect(id);
    await waitUntil(() => fileLinesAt(conn, verdictPath).length > 0);
    const lines = conn.lines();
    const committed = lines.findIndex((line) => line.event === 'state' && line.dirty === false && line.head !== base);
    const sent = lines.findIndex((line) => line.event === 'file' && line.path === verdictPath);
    expect(committed).toBeGreaterThanOrEqual(0);
    expect(sent).toBeGreaterThan(committed);
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktree, encoding: 'utf8' }).trim()).not.toBe(base);
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: worktree, encoding: 'utf8' }).trim()).toBe('');
    conn.close();
  });

  it('keeps the verdict back when the commit fails, and gives the reason in the state', async () => {
    const { id, stateRoot, worktree } = prepare();
    initRepo(worktree);
    writeFileSync(join(worktree, 'a.test.ts'), 'test\n');
    writeWorkerFile(stateRoot, 'verdict.json', verdict);

    const conn = connect(id);
    await waitUntil(() => linesOf(conn, 'state').some((line) => typeof line.error === 'string'));
    expect(fileLinesAt(conn, verdictPath)).toEqual([]);
    const entry = readDelivered(id)[verdictPath];
    expect(entry?.sha256).toBe(sha256Of(verdict));
    expect(entry?.rejected).toContain('not committed before the verdict');
    conn.close();
  });

  it('states the head before it sends a verdict over a clean worktree', async () => {
    setCommitIdentity();
    const { id, stateRoot, worktree } = prepare();
    initRepo(worktree);
    execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-q', '-m', 'agent work'], { cwd: worktree });
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktree, encoding: 'utf8' }).trim();
    writeWorkerFile(stateRoot, 'verdict.json', verdict);

    const conn = connect(id);
    await waitUntil(() => fileLinesAt(conn, verdictPath).length > 0);
    const lines = conn.lines();
    const known = lines.findIndex((line) => line.event === 'state' && line.head === head);
    const sent = lines.findIndex((line) => line.event === 'file' && line.path === verdictPath);
    expect(known).toBeGreaterThanOrEqual(0);
    expect(sent).toBeGreaterThan(known);
    conn.close();
  });

  it('sends a rejected verdict again when its bytes change and the head does not', async () => {
    const { id, stateRoot, worktree } = prepare();
    initRepo(worktree);
    writeWorkerFile(stateRoot, 'verdict.json', verdict);

    const conn = connect(id);
    await waitUntil(() => fileLinesAt(conn, verdictPath).length === 1);
    conn.send({ event: 'stored', path: verdictPath, sha256: sha256Of(verdict), rejected: 'the verdict is not valid JSON' });
    await waitUntil(() => readDelivered(id)[verdictPath]?.rejected !== undefined);

    const fixed = '{"verdict":"reject"}\n';
    writeWorkerFile(stateRoot, 'verdict.json', fixed);
    await waitUntil(() => fileLinesAt(conn, verdictPath).length === 2);
    expect(bytesOf(fileLinesAt(conn, verdictPath)[1])).toEqual(Buffer.from(fixed));
    conn.close();
  });

  it('sends a rejected verdict again when the head moved after it was sent', async () => {
    setCommitIdentity();
    const { id, stateRoot, worktree } = prepare();
    initRepo(worktree);
    writeWorkerFile(stateRoot, 'verdict.json', verdict);

    const conn = connect(id);
    await waitUntil(() => fileLinesAt(conn, verdictPath).length === 1);
    execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-q', '-m', 'agent work'], { cwd: worktree });
    conn.send({ event: 'stored', path: verdictPath, sha256: sha256Of(verdict), rejected: 'the verdict is not valid JSON' });
    await waitUntil(() => readDelivered(id)[verdictPath]?.rejected !== undefined);
    await waitUntil(() => fileLinesAt(conn, verdictPath).length === 2);
    expect(bytesOf(fileLinesAt(conn, verdictPath)[1])).toEqual(Buffer.from(verdict));
    conn.close();
  });

  it('does not send a rejected verdict again while neither its head nor its bytes change', async () => {
    const { id, stateRoot, worktree } = prepare();
    initRepo(worktree);
    writeWorkerFile(stateRoot, 'verdict.json', verdict);

    const conn = connect(id);
    await waitUntil(() => fileLinesAt(conn, verdictPath).length === 1);
    conn.send({ event: 'stored', path: verdictPath, sha256: sha256Of(verdict), rejected: 'the verdict is not valid JSON' });
    await waitUntil(() => readDelivered(id)[verdictPath]?.rejected !== undefined);
    await pause(10);
    expect(fileLinesAt(conn, verdictPath)).toHaveLength(1);
    conn.close();
  });

  it.skipIf(process.platform === 'win32')('keeps a long commit failure within the state line', async () => {
    setCommitIdentity();
    const { id, stateRoot, worktree } = prepare();
    initRepo(worktree);
    writeHook(worktree, 'pre-commit', `yes x | head -c ${LONG_OUTPUT_BYTES} >&2\nexit 1\n`);
    writeFileSync(join(worktree, 'a.test.ts'), 'test\n');
    writeWorkerFile(stateRoot, 'verdict.json', verdict);

    const conn = connect(id);
    await waitUntil(() => linesOf(conn, 'state').some((line) => typeof line.error === 'string'));
    const error = String(linesOf(conn, 'state').find((line) => typeof line.error === 'string')?.error);
    expect(error.startsWith(`${verdictPath}: the worker changes were not committed before the verdict`)).toBe(true);
    expect(error.length).toBeLessThanOrEqual(ERROR_MAX_CHARS);
    conn.close();
  });

  it.skipIf(process.platform === 'win32')('does not take the token back from a newer connection that took it during a commit', async () => {
    setCommitIdentity();
    const { id, dir, stateRoot, worktree } = prepare();
    initRepo(worktree);
    const newer = JSON.stringify({ token: 'newer-connection', verdict_heads: {} });
    writeHook(worktree, 'pre-commit', `printf '%s' '${newer}' > '${join(dir, 'sync.json')}'\nexit 1\n`);
    writeFileSync(join(worktree, 'a.test.ts'), 'test\n');
    writeWorkerFile(stateRoot, 'verdict.json', verdict);

    const conn = connect(id);
    await waitUntil(() => readDelivered(id)[verdictPath]?.rejected !== undefined);
    expect(JSON.parse(readFileSync(join(dir, 'sync.json'), 'utf8'))).toMatchObject({ token: 'newer-connection' });
    conn.close();
  });

  it.skipIf(process.platform === 'win32')('clears the commit refusal of a verdict once the verdict is sent, and reports the same refusal again when it recurs', async () => {
    setCommitIdentity();
    const { id, dir, stateRoot, worktree } = prepare();
    initRepo(worktree);
    writeAgentRun(dir, true);
    writeHook(worktree, 'pre-commit', 'echo refused >&2\nexit 1\n');
    writeFileSync(join(worktree, 'a.test.ts'), 'test\n');
    writeWorkerFile(stateRoot, 'verdict.json', verdict);

    const conn = connect(id);
    await waitUntil(() => linesOf(conn, 'state').some((line) => typeof line.error === 'string'));
    const refusal = String(linesOf(conn, 'state').find((line) => typeof line.error === 'string')?.error);

    // The hook is removed: the commit works, the verdict goes out, and no state line before it names the refusal.
    const removed = conn.lines().length;
    rmSync(join(worktree, '.git', 'hooks', 'pre-commit'));
    await waitUntil(() => fileLinesAt(conn, verdictPath).length === 1);
    const afterRemoval = conn.lines().slice(removed);
    const sent = afterRemoval.findIndex((line) => line.event === 'file' && line.path === verdictPath);
    expect(sent).toBeGreaterThanOrEqual(0);
    expect(afterRemoval.slice(0, sent).filter((line) => line.event === 'state' && line.error !== undefined)).toEqual([]);

    // The hook comes back with new work and a new verdict: the refusal is reported again, with the same text.
    const again = conn.lines().length;
    writeHook(worktree, 'pre-commit', 'echo refused >&2\nexit 1\n');
    writeFileSync(join(worktree, 'b.test.ts'), 'test\n');
    writeWorkerFile(stateRoot, 'verdict.json', '{"verdict":"reject","note":"second"}\n');
    await waitUntil(() => conn.lines().slice(again).some((line) => line.event === 'state' && line.error !== undefined));
    expect(conn.lines().slice(again).find((line) => line.event === 'state' && line.error !== undefined)?.error).toBe(refusal);
    expect(fileLinesAt(conn, verdictPath)).toHaveLength(1);
    conn.close();
  });
});

describe('host refusals', () => {
  const verdictPath = `workers/${WORKER}/verdict.json`;
  const verdict = '{"verdict":"approve"}\n';
  const oversized = 'x'.repeat(70 * 1024);

  it('names each refusal in its own state line when two verdicts are refused in one tick', async () => {
    const { id, dir, stateRoot, worktree } = prepare();
    initRepo(worktree);
    writeAgentRun(dir, false);
    writeFileSync(join(worktree, 'a.test.ts'), 'test\n');
    const other = `workers/${WORKER}/verdict-1-1.json`;
    writeWorkerFile(stateRoot, 'verdict.json', verdict);
    writeWorkerFile(stateRoot, 'verdict-1-1.json', verdict);

    const conn = connect(id);
    await waitUntil(() => errorsOf(conn).some((error) => error.startsWith(`${verdictPath}: `)) && errorsOf(conn).some((error) => error.startsWith(`${other}: `)));
    expect(fileLinesAt(conn, verdictPath)).toEqual([]);
    expect(fileLinesAt(conn, other)).toEqual([]);
    conn.close();
  });

  it('announces a refusal the host stored before once on a new connection', async () => {
    const { id, stateRoot } = prepare();
    const path = `workers/${WORKER}/heartbeat.json`;
    writeWorkerFile(stateRoot, 'heartbeat.json', oversized);
    const first = connect(id);
    await waitUntil(() => readDelivered(id)[path]?.rejected !== undefined);
    first.close();
    expect(await first.done).toBe('input_ended');

    const second = connect(id);
    await waitUntil(() => errorsOf(second).length > 0);
    expect(new Set(errorsOf(second))).toEqual(new Set([`${path}: larger than 65536 bytes`]));
    expect(fileLinesAt(second, path)).toEqual([]);
    second.close();
  });

  it('announces a stored verdict refusal on a new connection, when the verdict and its head are unchanged', async () => {
    const { id, dir, stateRoot, worktree } = prepare();
    const head = initRepo(worktree);
    writeFileSync(join(dir, 'sync.json'), JSON.stringify({ token: 'older-connection', verdict_heads: { [verdictPath]: head } }));
    writeFileSync(join(dir, 'delivered.json'), JSON.stringify({
      [verdictPath]: { sha256: sha256Of(verdict), rejected: 'the verdict is not valid JSON', host_refused: true },
    }));
    writeWorkerFile(stateRoot, 'verdict.json', verdict);

    const conn = connect(id);
    await waitUntil(() => errorsOf(conn).length > 0);
    expect(new Set(errorsOf(conn))).toEqual(new Set([`${verdictPath}: the verdict is not valid JSON`]));
    expect(fileLinesAt(conn, verdictPath)).toEqual([]);
    conn.close();
  });

  it('does not announce a refusal of the leader', async () => {
    const { id, dir, stateRoot, worktree } = prepare();
    const head = initRepo(worktree);
    writeFileSync(join(dir, 'sync.json'), JSON.stringify({ token: 'older-connection', verdict_heads: { [verdictPath]: head } }));
    writeFileSync(join(dir, 'delivered.json'), JSON.stringify({
      [verdictPath]: { sha256: sha256Of(verdict), rejected: 'the verdict is not valid JSON' },
    }));
    writeWorkerFile(stateRoot, 'verdict.json', verdict);

    const conn = connect(id);
    await pause(10);
    expect(errorsOf(conn)).toEqual([]);
    expect(fileLinesAt(conn, verdictPath)).toEqual([]);
    conn.close();
  });

  it('keeps the refusal of the host when the leader answers a version sent before the refused one', async () => {
    const { id, stateRoot } = prepare();
    const path = `workers/${WORKER}/status.json`;
    const marker = `workers/${WORKER}/files/in/marker.txt`;
    const small = '{"state":"working"}\n';
    writeWorkerFile(stateRoot, 'status.json', small);

    const conn = connect(id);
    await waitUntil(() => fileLinesAt(conn, path).length === 1);
    writeWorkerFile(stateRoot, 'status.json', oversized);
    await waitUntil(() => readDelivered(id)[path]?.rejected !== undefined);

    // The answer to the version sent first arrives after the refusal. A line after it shows that the host has handled it.
    conn.send({ event: 'stored', path, sha256: sha256Of(small) });
    sendFile(conn, marker, Buffer.from('m'));
    await waitUntil(() => storedLines(conn).some((line) => line.path === marker));
    expect(readDelivered(id)[path]).toMatchObject({
      sha256: sha256Of(oversized),
      rejected: 'larger than 65536 bytes',
      host_refused: true,
    });
    conn.close();
  });

  it('drops the refusal of a file once the file is sent, and no state line after the send names it', async () => {
    const { id, stateRoot } = prepare();
    const path = `workers/${WORKER}/heartbeat.json`;
    writeWorkerFile(stateRoot, 'heartbeat.json', oversized);
    const conn = connect(id);
    await waitUntil(() => errorsOf(conn).length > 0);

    writeWorkerFile(stateRoot, 'heartbeat.json', '{"beat":2}\n');
    await waitUntil(() => fileLinesAt(conn, path).length === 1);
    const sent = conn.lines().findIndex((line) => line.event === 'file' && line.path === path);
    await waitUntil(() => conn.lines().slice(sent).some((line) => line.event === 'state'));
    expect(conn.lines().slice(sent).filter((line) => line.event === 'state' && line.error !== undefined)).toEqual([]);
    conn.close();
  });

  it('names a refusal stored earlier before any drained state on a new connection of a dead agent', async () => {
    const { id, stateRoot } = prepare();
    const path = `workers/${WORKER}/heartbeat.json`;
    const reason = 'larger than 65536 bytes';
    writeWorkerFile(stateRoot, 'heartbeat.json', oversized);
    writeFileSync(join(remoteWorkerDir(id), 'delivered.json'), JSON.stringify({
      [path]: { sha256: sha256Of(oversized), rejected: reason, host_refused: true },
    }));

    const conn = connect(id);
    await waitUntil(() => linesOf(conn, 'state').some((line) => line.drained === true));
    const states = linesOf(conn, 'state');
    const firstError = states.findIndex((line) => line.error === `${path}: ${reason}`);
    const firstDrained = states.findIndex((line) => line.drained === true);
    expect(firstError).toBeGreaterThanOrEqual(0);
    expect(firstDrained).toBeGreaterThan(firstError);
    conn.close();
  });

  it('sends a drained state on a new connection of a dead agent with no refusal', async () => {
    const { id } = prepare();

    const conn = connect(id);
    await waitUntil(() => linesOf(conn, 'state').some((line) => line.alive === false && line.drained === true));
    expect(errorsOf(conn)).toEqual([]);
    conn.close();
  });
});

describe.skipIf(!REAL_TMUX)('nudge in a real tmux session', () => {
  let tmuxDir = '';

  beforeEach(() => {
    tmuxDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-tmux-')));
    process.env.TMUX_TMPDIR = tmuxDir;
  });

  afterEach(() => {
    try {
      execFileSync('tmux', ['-L', TMUX_SOCKET, 'kill-server'], { stdio: 'ignore' });
    } catch {
      // No tmux server of this test is running.
    }
    rmSync(tmuxDir, { recursive: true, force: true });
  });

  it('types the nudge into the agent session of the worker', async () => {
    const { id } = prepare();
    execFileSync('tmux', ['-L', TMUX_SOCKET, 'new-session', '-d', '-s', id, 'cat'], { stdio: 'ignore' });
    const conn = connect(id);
    conn.send({ event: 'nudge', text: 'wake up' });
    await waitUntil(() => paneText(id).includes('wake up'));
    conn.close();
  });
});

function paneText(id: string): string {
  return execFileSync('tmux', ['-L', TMUX_SOCKET, 'capture-pane', '-p', '-t', `=${id}:`], { encoding: 'utf8' });
}

describe('agent end', () => {
  it('sends the last files of an agent that ends before the state that says it ended', async () => {
    const { id, dir, stateRoot } = prepare();
    writeAgentRun(dir, true);
    const conn = connect(id);
    await waitUntil(() => linesOf(conn, 'state').some((line) => line.alive === true));

    const path = `workers/${WORKER}/heartbeat.json`;
    writeWorkerFile(stateRoot, 'heartbeat.json', '{"beat":2}\n');
    writeAgentRun(dir, false);
    await waitUntil(() => fileLinesAt(conn, path).length === 1);
    await waitUntil(() => linesOf(conn, 'state').some((line) => line.alive === false));

    const lines = conn.lines();
    const sent = lines.findIndex((line) => line.event === 'file' && line.path === path);
    const ended = lines.findIndex((line) => line.event === 'state' && line.alive === false);
    expect(sent).toBeGreaterThanOrEqual(0);
    expect(sent).toBeLessThan(ended);
    conn.close();
  });

  it('checks the files again after the agent ends, before it reports the worker drained', async () => {
    const stamp = 1_700_000_000;
    const { id, dir, stateRoot } = prepare();
    const path = `workers/${WORKER}/heartbeat.json`;
    const file = writeWorkerFile(stateRoot, 'heartbeat.json', 'aaaa');
    utimesSync(file, stamp, stamp);
    writeAgentRun(dir, true);

    const conn = connect(id);
    await waitUntil(() => fileLinesAt(conn, path).length === 1);
    conn.send({ event: 'stored', path, sha256: sha256Of('aaaa') });
    await waitUntil(() => readDelivered(id)[path] !== undefined);

    // Same size and time as before: while the agent runs, the file is not read again.
    writeFileSync(file, 'bbbb');
    utimesSync(file, stamp, stamp);
    await pause(10);
    expect(fileLinesAt(conn, path)).toHaveLength(1);

    writeAgentRun(dir, false);
    await waitUntil(() => fileLinesAt(conn, path).length === 2);
    expect(bytesOf(fileLinesAt(conn, path)[1])).toEqual(Buffer.from('bbbb'));
    const stateAtSend = conn.lines().filter((line) => line.event === 'state').pop();
    expect(stateAtSend).toMatchObject({ alive: false, drained: false });

    conn.send({ event: 'stored', path, sha256: sha256Of('bbbb') });
    await waitUntil(() => conn.lines().some((line) => line.event === 'state' && line.alive === false && line.drained === true));
    conn.close();
  });

  it('keeps the agent alive in the state before a verdict, when the agent ends before the verdict is sent', async () => {
    const { id, dir, stateRoot, worktree } = prepare();
    initRepo(worktree);
    writeAgentRun(dir, true);
    const conn = connect(id);
    await waitUntil(() => linesOf(conn, 'state').some((line) => line.alive === true));

    const path = `workers/${WORKER}/verdict.json`;
    writeWorkerFile(stateRoot, 'verdict.json', '{"verdict":"approve"}\n');
    writeAgentRun(dir, false);
    await waitUntil(() => fileLinesAt(conn, path).length === 1);
    await waitUntil(() => linesOf(conn, 'state').some((line) => line.alive === false));

    const lines = conn.lines();
    const sent = lines.findIndex((line) => line.event === 'file' && line.path === path);
    const ended = lines.findIndex((line) => line.event === 'state' && line.alive === false);
    expect(sent).toBeGreaterThanOrEqual(0);
    expect(sent).toBeLessThan(ended);
    expect(lines.slice(0, sent).filter((line) => line.event === 'state').pop()).toMatchObject({ alive: true, drained: false });
    conn.close();
  });
});
