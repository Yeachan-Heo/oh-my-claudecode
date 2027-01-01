/**
 * The host side of worker_stop: keep leaves the copy, remove clears it only when nothing in it is still needed. Each test runs against
 * a real git repository in a temporary config root, prepared by workerPrepare.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { RemoteError } from '../../../scripts/lib/remote-runs.mjs';
import { workerPrepare } from '../remote-host.js';
import { workerStop } from '../remote-host-stop.js';
import { recordDelivered, remoteWorkerDir, workerBranch, workerRef, workerStateRoot } from '../remote-host-store.js';
import { remoteWorkerId } from '../remote-protocol.js';

const TEAM = 'team-a';
const WORKER = 'w1';
const GRANT = 'alpha';
const OTHER_GRANT = 'beta';
const ID = remoteWorkerId(TEAM, WORKER, 'instance-1');
const ENV_KEYS = ['OMC_HOME', 'HOME', 'USERPROFILE', 'TMUX_TMPDIR'] as const;
const GIT_ENV = {
  GIT_AUTHOR_NAME: 'Test Author',
  GIT_AUTHOR_EMAIL: 'author@example.invalid',
  GIT_COMMITTER_NAME: 'Test Committer',
  GIT_COMMITTER_EMAIL: 'committer@example.invalid',
};

let root: string;
let tmuxDir: string;
let repo: string;
let base: string;
const savedEnv = new Map<string, string | undefined>();

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV } });
}

function sha(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function refExists(ref: string): boolean {
  try {
    git(repo, ['rev-parse', '--verify', '--quiet', ref]);
    return true;
  } catch {
    return false;
  }
}

function makeRepo(): { repo: string; base: string } {
  const dir = join(root, 'repo');
  mkdirSync(dir);
  git(dir, ['init', '-q']);
  writeFileSync(join(dir, 'README.md'), 'base\n');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '-q', '-m', 'base']);
  return { repo: dir, base: git(dir, ['rev-parse', 'HEAD']).trim() };
}

function spec(): Record<string, unknown> {
  return { repo, team: TEAM, worker: WORKER, agent: 'claude', model: null, effort: null, role: null, base_commit: base };
}

function prepare(id = ID) {
  return workerPrepare({ grant: GRANT, worker_id: id, spec: spec() });
}

function worktreeOf(): string {
  return join(remoteWorkerDir(ID), 'worktree');
}

function stateRootOf(): string {
  return workerStateRoot(ID, TEAM);
}

function stop(mode: 'keep' | 'remove', fetchedHead?: string, grant = GRANT) {
  return workerStop({
    grant,
    worker_id: ID,
    mode,
    ...(fetchedHead === undefined ? {} : { fetched_head: fetchedHead }),
  });
}

function commitInWorktree(name: string, text: string): string {
  writeFileSync(join(worktreeOf(), name), text);
  git(worktreeOf(), ['add', name]);
  git(worktreeOf(), ['commit', '-q', '-m', `add ${name}`]);
  return git(worktreeOf(), ['rev-parse', 'HEAD']).trim();
}

/** The code of the RemoteError the async run rejects with, or undefined when it resolves or rejects with something else. */
async function codeOf(run: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await run();
  } catch (error) {
    return error instanceof RemoteError ? error.code : undefined;
  }
  return undefined;
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-remote-host-stop-')));
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
  process.env.OMC_HOME = root;
  tmuxDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-tmux-stop-')));
  process.env.TMUX_TMPDIR = tmuxDir;
  const home = join(root, 'home');
  mkdirSync(home);
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  ({ repo, base } = makeRepo());
  writeFileSync(join(root, 'remote-workspaces.json'), JSON.stringify([repo]));
  writeFileSync(join(root, 'remote-ceiling.json'), JSON.stringify({ permission_mode: 'bypassPermissions' }));
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  rmSync(root, { recursive: true, force: true });
  rmSync(tmuxDir, { recursive: true, force: true });
});

describe('worker_stop keep', () => {
  it('stops the worker and keeps its copy, its commits and its branch', async () => {
    await prepare();
    const head = commitInWorktree('work.txt', 'work\n');

    expect(await stop('keep')).toEqual({ event: 'stopped' });
    expect(existsSync(worktreeOf())).toBe(true);
    expect(git(repo, ['rev-parse', `refs/heads/${workerBranch(ID)}`]).trim()).toBe(head);
  });

  it('restores the commits when the copy is gone and the worker is prepared again', async () => {
    await prepare();
    const head = commitInWorktree('work.txt', 'work\n');
    await stop('keep');
    rmSync(worktreeOf(), { recursive: true, force: true });

    await expect(prepare()).resolves.toMatchObject({ event: 'prepared' });
    expect(git(worktreeOf(), ['rev-parse', 'HEAD']).trim()).toBe(head);
  });

  it('refuses to stop a worker whose agent is still running or whose identity cannot be read', async () => {
    await prepare();
    // An identity that is not a valid start identity is unreadable, so the agent is taken as alive and nothing is signalled.
    writeFileSync(join(remoteWorkerDir(ID), 'run.json'), JSON.stringify({
      pid: process.pid,
      start_identity: 'unreadable',
      run: 1,
      launch_attempt_id: 'attempt-1',
      started_at: new Date().toISOString(),
    }));

    expect(await codeOf(() => stop('keep'))).toBe('worker_conflict');
    expect(await codeOf(() => stop('remove', base))).toBe('worker_conflict');
    expect(existsSync(worktreeOf())).toBe(true);
    expect(refExists(`refs/heads/${workerBranch(ID)}`)).toBe(true);
  });
});

describe('worker_stop remove', () => {
  it('removes the worktree, the branch, the ref and the directory when the head is fetched', async () => {
    await prepare();
    git(repo, ['update-ref', workerRef(ID), base]);

    expect(await stop('remove', base)).toEqual({ event: 'stopped' });
    expect(existsSync(remoteWorkerDir(ID))).toBe(false);
    expect(refExists(`refs/heads/${workerBranch(ID)}`)).toBe(false);
    expect(refExists(workerRef(ID))).toBe(false);
    expect(git(repo, ['branch', '--list', 'omc-remote/*']).trim()).toBe('');
  });

  it('reports a second removal as missing', async () => {
    await prepare();
    await stop('remove', base);

    expect(await stop('remove', base)).toEqual({ event: 'stopped', missing: true });
  });

  it('keeps a dirty copy and names dirty as the reason', async () => {
    await prepare();
    writeFileSync(join(worktreeOf(), 'note.txt'), 'not committed\n');

    expect(await stop('remove', base)).toEqual({ event: 'stopped', kept: remoteWorkerDir(ID), reason: 'dirty' });
    expect(existsSync(join(worktreeOf(), 'note.txt'))).toBe(true);
    expect(refExists(`refs/heads/${workerBranch(ID)}`)).toBe(true);
  });

  it('keeps commits that were not fetched, also when the copy is gone and only the branch is left', async () => {
    await prepare();
    const head = commitInWorktree('work.txt', 'work\n');

    expect(await stop('remove', base)).toEqual({ event: 'stopped', kept: remoteWorkerDir(ID), reason: 'not_fetched' });
    expect(existsSync(worktreeOf())).toBe(true);

    rmSync(worktreeOf(), { recursive: true, force: true });
    expect(await stop('remove', base)).toEqual({ event: 'stopped', kept: remoteWorkerDir(ID), reason: 'not_fetched' });
    expect(git(repo, ['rev-parse', `refs/heads/${workerBranch(ID)}`]).trim()).toBe(head);
  });

  it('keeps a copy whose outbox entry has no reply and names undelivered as the reason', async () => {
    await prepare();
    writeFileSync(join(remoteWorkerDir(ID), 'outbox', '000000000001-req-1.json'), '{}');

    expect(await stop('remove', base)).toEqual({ event: 'stopped', kept: remoteWorkerDir(ID), reason: 'undelivered' });
    expect(existsSync(join(remoteWorkerDir(ID), 'outbox', '000000000001-req-1.json'))).toBe(true);
  });

  it('keeps a copy with a file the leader rejected at its current version and names files_not_sent as the reason', async () => {
    await prepare();
    const rel = `workers/${WORKER}/files/out/a.pdf`;
    const bytes = Buffer.from('report\n');
    writeFileSync(join(stateRootOf(), rel), bytes);
    recordDelivered(ID, { [rel]: { sha256: sha(bytes), rejected: 'too large for the leader' } });

    expect(await stop('remove', base)).toEqual({ event: 'stopped', kept: remoteWorkerDir(ID), reason: 'files_not_sent' });
    expect(existsSync(join(stateRootOf(), rel))).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('keeps a copy with a file whose name has a colon that the leader rejected and names files_not_sent as the reason', async () => {
    await prepare();
    const rel = `workers/${WORKER}/files/out/report-03:00.md`;
    const bytes = Buffer.from('report at three\n');
    writeFileSync(join(stateRootOf(), rel), bytes);
    recordDelivered(ID, { [rel]: { sha256: sha(bytes), rejected: 'the leader cannot store this path (ENOENT)' } });

    expect(await stop('remove', base)).toEqual({ event: 'stopped', kept: remoteWorkerDir(ID), reason: 'files_not_sent' });
    expect(existsSync(join(stateRootOf(), rel))).toBe(true);
  });

  it('keeps a copy whose verdict the leader rejected and names files_not_sent as the reason', async () => {
    await prepare();
    const rel = `workers/${WORKER}/verdict.json`;
    const bytes = Buffer.from('{"verdict":"approve"}\n');
    mkdirSync(join(stateRootOf(), 'workers', WORKER), { recursive: true });
    writeFileSync(join(stateRootOf(), rel), bytes);
    recordDelivered(ID, { [rel]: { sha256: sha(bytes), rejected: 'merge_failed: the leader cannot move the branch' } });

    expect(await stop('remove', base)).toEqual({ event: 'stopped', kept: remoteWorkerDir(ID), reason: 'files_not_sent' });
    expect(existsSync(join(stateRootOf(), rel))).toBe(true);
    expect(existsSync(worktreeOf())).toBe(true);
  });

  it('removes the copy when the leader accepted the verdict', async () => {
    await prepare();
    git(repo, ['update-ref', workerRef(ID), base]);
    const rel = `workers/${WORKER}/verdict.json`;
    const bytes = Buffer.from('{"verdict":"approve"}\n');
    mkdirSync(join(stateRootOf(), 'workers', WORKER), { recursive: true });
    writeFileSync(join(stateRootOf(), rel), bytes);
    recordDelivered(ID, { [rel]: { sha256: sha(bytes) } });

    expect(await stop('remove', base)).toEqual({ event: 'stopped' });
    expect(existsSync(remoteWorkerDir(ID))).toBe(false);
  });

  it('does not let a state file of the team in the worktree block the removal', async () => {
    await prepare();
    mkdirSync(join(worktreeOf(), '.omc', 'state'), { recursive: true });
    writeFileSync(join(worktreeOf(), '.omc', 'state', 'x.json'), '{}\n');

    expect(await stop('remove', base)).toEqual({ event: 'stopped' });
    expect(existsSync(remoteWorkerDir(ID))).toBe(false);
  });

  it('lets the same team and worker be prepared again with a new instance id after removal', async () => {
    await prepare();
    await stop('remove', base);
    const next = remoteWorkerId(TEAM, WORKER, 'instance-2');

    expect(next).not.toBe(ID);
    await expect(prepare(next)).resolves.toMatchObject({ event: 'prepared', worker_id: next });
    expect(existsSync(join(remoteWorkerDir(next), 'worktree'))).toBe(true);
  });

  it('reports a worker of another grant as missing and leaves it untouched', async () => {
    await prepare();
    const bundle = join(remoteWorkerDir(ID), `in-${OTHER_GRANT}.bundle`);
    writeFileSync(bundle, 'not yours');

    expect(await stop('remove', base, OTHER_GRANT)).toEqual({ event: 'stopped', missing: true });
    expect(existsSync(worktreeOf())).toBe(true);
    expect(existsSync(bundle)).toBe(true);
  });

  it('drops only the bundle of its grant when the worker has no spec, then the empty directory', async () => {
    const dir = remoteWorkerDir(ID);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `in-${GRANT}.bundle`), 'bundle');

    expect(await stop('remove', base)).toEqual({ event: 'stopped', missing: true });
    expect(existsSync(join(dir, `in-${GRANT}.bundle`))).toBe(false);
    expect(existsSync(dir)).toBe(false);
  });

  it('keeps a directory that still holds another file when the worker has no spec', async () => {
    const dir = remoteWorkerDir(ID);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `in-${GRANT}.bundle`), 'bundle');
    writeFileSync(join(dir, `in-${OTHER_GRANT}.bundle`), 'other');

    expect(await stop('remove', base)).toEqual({ event: 'stopped', missing: true });
    expect(existsSync(join(dir, `in-${GRANT}.bundle`))).toBe(false);
    expect(readdirSync(dir)).toEqual([`in-${OTHER_GRANT}.bundle`]);
  });
});
