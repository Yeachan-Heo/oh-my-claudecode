/**
 * Tests of fetchRemoteBranch. The host is a repository of its own, and transfer is replaced by a stub that writes a real
 * bundle of that repository, the way the host sends it. Each test runs with HOME, USERPROFILE and OMC_HOME in a temporary
 * directory, and none of them depends on the speed of the machine.
 */
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SshHost } from '../../lib/ssh-hosts.js';
import { fetchRemoteBranch, type RemoteBranchSpec } from '../remote-branch.js';
import { transfer, type TransferOptions, type TransferReply } from '../remote-transfer.js';

vi.mock('../remote-transfer.js', () => ({ transfer: vi.fn() }));

const transferMock = vi.mocked(transfer);
const WORKER_ID = 'team-a-worker-1-0123456789abcdef';
const BRANCH = 'omc-team/team-a/worker-1';
const HOST_REF = `refs/heads/omc-remote/${WORKER_ID}`;
const LEADER_REF = `refs/omc/remote/${WORKER_ID}`;
const HOST: SshHost = { scope: 'user', name: 'build', host: 'build.example.invalid' };
const ENV_KEYS = ['HOME', 'USERPROFILE', 'OMC_HOME'] as const;

let root: string;
let origin: string;
let leader: string;
let worktree: string;
let hostRepo: string;
let base: string;
const savedEnv = new Map<string, string | undefined>();

/** Runs git with no hooks, no signing and a fixed identity. Returns the output without its last newline. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function commitFile(repo: string, name: string, text: string, message: string): string {
  writeFileSync(join(repo, name), text);
  git(repo, 'add', '--', name);
  git(repo, 'commit', '-q', '-m', message);
  return git(repo, 'rev-parse', 'HEAD');
}

/** A new commit on the host's branch of the worker. */
function hostCommit(text: string): string {
  return commitFile(hostRepo, 'work.txt', text, 'host work');
}

/** Replaces the host's last commit with one that has other content. */
function hostAmend(text: string): string {
  writeFileSync(join(hostRepo, 'work.txt'), text);
  git(hostRepo, 'add', '--', 'work.txt');
  git(hostRepo, 'commit', '-q', '--amend', '--no-edit');
  return git(hostRepo, 'rev-parse', 'HEAD');
}

/** The host's side of worker_get for a bundle: the commits after `since`, or after the base commit without one. */
async function serveBundle(_host: SshHost, request: Record<string, unknown>, options: TransferOptions): Promise<TransferReply> {
  if (options.sink === undefined) throw new Error('the test host only sends bundles to a sink');
  const since = typeof request.since === 'string' ? request.since : base;
  git(hostRepo, 'bundle', 'create', options.sink, HOST_REF, `^${since}`);
  const bytes = readFileSync(options.sink);
  return {
    event: 'file',
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    head: git(hostRepo, 'rev-parse', HOST_REF),
  };
}

function specOf(
  fetchedHead: string | null,
  saveFetchedHead = vi.fn(async (_head: string): Promise<void> => {}),
): RemoteBranchSpec {
  return { host: HOST, workerId: WORKER_ID, repo: leader, worktree, branch: BRANCH, fetchedHead, saveFetchedHead };
}

const BRANCH_SWITCHED_MESSAGE = `The host's worker branch does not hold the worker's commits. On the host, run git switch omc-remote/${WORKER_ID}, then run the same command again.`;

function rewrittenMessage(sent: string): string {
  return `Commit ${sent} was already sent to the leader and is no longer in your branch. Run git reset --soft ${sent}, commit the result, then run the same command again.`;
}

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-remote-branch-')));
  const home = join(root, 'home');
  mkdirSync(home);
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.OMC_HOME = join(root, 'omc');

  origin = join(root, 'origin');
  mkdirSync(origin);
  git(origin, 'init', '-q', '-b', 'main');
  base = commitFile(origin, 'base.txt', 'base\n', 'base');
  leader = join(root, 'leader');
  git(root, 'clone', '-q', origin, leader);
  worktree = join(root, 'worktree');
  git(leader, 'worktree', 'add', '-q', '-b', BRANCH, worktree, base);
  hostRepo = join(root, 'host');
  git(root, 'clone', '-q', origin, hostRepo);
  git(hostRepo, 'checkout', '-q', '-b', `omc-remote/${WORKER_ID}`);

  transferMock.mockReset();
  transferMock.mockImplementation(serveBundle);
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  rmSync(root, { recursive: true, force: true });
});

describe('fetchRemoteBranch', () => {
  it('fetches a commit the leader lacks, moves the worker branch and its copy to it, and saves the head', async () => {
    const head = hostCommit('one\n');
    const save = vi.fn(async (_head: string): Promise<void> => {});

    expect(await fetchRemoteBranch(specOf(null, save), head)).toEqual({ fetched_head: head });

    expect(git(leader, 'rev-parse', LEADER_REF)).toBe(head);
    expect(git(leader, 'rev-parse', BRANCH)).toBe(head);
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(head);
    expect(save).toHaveBeenCalledWith(head);
    expect(transferMock.mock.calls[0]?.[1]).toEqual({ op: 'worker_get', worker_id: WORKER_ID, kind: 'bundle' });
  });

  it('asks the host only for the commits after the fetched head', async () => {
    const first = hostCommit('one\n');
    await fetchRemoteBranch(specOf(null), first);
    const second = hostCommit('two\n');

    expect(await fetchRemoteBranch(specOf(first), second)).toEqual({ fetched_head: second });

    expect(transferMock.mock.calls[1]?.[1]).toEqual({ op: 'worker_get', worker_id: WORKER_ID, kind: 'bundle', since: first });
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(second);
  });

  it('takes a commit the leader already has without asking the host', async () => {
    const head = hostCommit('one\n');
    await fetchRemoteBranch(specOf(null), head);
    transferMock.mockClear();

    expect(await fetchRemoteBranch(specOf(head), head)).toEqual({ fetched_head: head });
    expect(transferMock).not.toHaveBeenCalled();
  });

  it('refuses a bundle whose head is not the head the host reported, and does not save it', async () => {
    hostCommit('one\n');
    const save = vi.fn(async (_head: string): Promise<void> => {});
    const reported = '1'.repeat(40);

    expect(await fetchRemoteBranch(specOf(null, save), reported)).toEqual({
      fetched_head: null,
      error: { code: 'remote_branch_switched', message: BRANCH_SWITCHED_MESSAGE },
    });
    expect(save).not.toHaveBeenCalled();
    expect(git(leader, 'rev-parse', BRANCH)).toBe(base);
  });

  it('reports a branch switched on the host when the host works on a detached head the worker branch lacks', async () => {
    hostCommit('one\n');
    git(hostRepo, 'checkout', '-q', '--detach');
    const detached = commitFile(hostRepo, 'work.txt', 'detached\n', 'detached work');
    const save = vi.fn(async (_head: string): Promise<void> => {});

    expect(await fetchRemoteBranch(specOf(null, save), detached)).toEqual({
      fetched_head: null,
      error: { code: 'remote_branch_switched', message: BRANCH_SWITCHED_MESSAGE },
    });
    expect(save).not.toHaveBeenCalled();
    expect(git(leader, 'rev-parse', BRANCH)).toBe(base);
  });

  it('reports a branch switched on the host when the host has no bundle of the worker branch', async () => {
    const head = hostCommit('one\n');
    const save = vi.fn(async (_head: string): Promise<void> => {});
    transferMock.mockResolvedValueOnce({ event: 'file', missing: true });

    expect(await fetchRemoteBranch(specOf(null, save), head)).toEqual({
      fetched_head: null,
      error: { code: 'remote_branch_switched', message: BRANCH_SWITCHED_MESSAGE },
    });
    expect(save).not.toHaveBeenCalled();
    expect(git(leader, 'rev-parse', BRANCH)).toBe(base);
  });

  it('refuses a head that is not a commit id, and a worker id that is not a remote worker id, before it asks the host', async () => {
    expect(await fetchRemoteBranch(specOf(null), '--upload-pack=x')).toEqual({
      fetched_head: null,
      error: { code: 'remote_result_not_fetched', message: 'the host sent no valid head' },
    });
    expect(await fetchRemoteBranch({ ...specOf(null), workerId: 'not a worker' }, '1'.repeat(40))).toEqual({
      fetched_head: null,
      error: { code: 'remote_result_not_fetched', message: 'the worker id is not a remote worker id' },
    });
    expect(transferMock).not.toHaveBeenCalled();
  });

  it('keeps the fetched head and the worker branch when the transfer fails', async () => {
    transferMock.mockRejectedValue(new Error('ssh ended with exit code 255'));
    const head = hostCommit('one\n');
    const save = vi.fn(async (_head: string): Promise<void> => {});

    expect(await fetchRemoteBranch(specOf(null, save), head)).toEqual({
      fetched_head: null,
      error: { code: 'remote_result_not_fetched', message: 'ssh ended with exit code 255' },
    });
    expect(save).not.toHaveBeenCalled();
    expect(git(leader, 'rev-parse', BRANCH)).toBe(base);
  });

  it('keeps the fetched head when the host answers with an error', async () => {
    transferMock.mockResolvedValue({ event: 'error', code: 'bundle_failed', message: 'git could not create the bundle' });
    const head = hostCommit('one\n');

    expect(await fetchRemoteBranch(specOf(null), head)).toEqual({
      fetched_head: null,
      error: { code: 'remote_result_not_fetched', message: 'the host could not send the bundle: bundle_failed' },
    });
    expect(git(leader, 'rev-parse', BRANCH)).toBe(base);
  });

  it('reports a rewritten history with the commit the leader sent, keeps the branch there, and does so again after a second amend', async () => {
    const sent = hostCommit('one\n');
    await fetchRemoteBranch(specOf(null), sent);
    const rewritten = hostAmend('amended\n');

    expect(await fetchRemoteBranch(specOf(sent), rewritten)).toEqual({
      fetched_head: rewritten,
      error: { code: 'remote_history_rewritten', message: rewrittenMessage(sent) },
    });
    expect(git(leader, 'rev-parse', BRANCH)).toBe(sent);
    expect(git(leader, 'rev-parse', LEADER_REF)).toBe(rewritten);

    const amendedAgain = hostAmend('amended twice\n');
    expect(await fetchRemoteBranch(specOf(rewritten), amendedAgain)).toEqual({
      fetched_head: amendedAgain,
      error: { code: 'remote_history_rewritten', message: rewrittenMessage(sent) },
    });
    expect(git(leader, 'rev-parse', BRANCH)).toBe(sent);
  });

  it('fast-forwards the worker branch once the host commits on top of the sent commit, as the message advises', async () => {
    const sent = hostCommit('one\n');
    await fetchRemoteBranch(specOf(null), sent);
    const rewritten = hostAmend('amended\n');
    await fetchRemoteBranch(specOf(sent), rewritten);
    git(hostRepo, 'reset', '-q', '--soft', sent);
    const advised = hostCommit('amended\n');

    expect(await fetchRemoteBranch(specOf(rewritten), advised)).toEqual({ fetched_head: advised });
    expect(git(leader, 'rev-parse', BRANCH)).toBe(advised);
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(advised);
  });

  it('reports a fast-forward that the leader copy of the worker blocks, and still saves the head', async () => {
    const head = hostCommit('one\n');
    writeFileSync(join(worktree, 'work.txt'), 'local\n');
    const save = vi.fn(async (_head: string): Promise<void> => {});

    const result = await fetchRemoteBranch(specOf(null, save), head);

    expect(result.fetched_head).toBe(head);
    expect(result.error?.code).toBe('remote_merge_failed');
    expect(save).toHaveBeenCalledWith(head);
    expect(git(leader, 'rev-parse', BRANCH)).toBe(base);
  });

  describe.skipIf(process.platform === 'win32')('hooks', () => {
    it('runs none of the hooks of the leader repository', async () => {
      const marker = join(root, 'hook-ran');
      for (const name of ['post-merge', 'reference-transaction']) {
        const hook = join(leader, '.git', 'hooks', name);
        writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`);
        chmodSync(hook, 0o755);
      }
      const head = hostCommit('one\n');

      expect(await fetchRemoteBranch(specOf(null), head)).toEqual({ fetched_head: head });
      expect(git(worktree, 'rev-parse', 'HEAD')).toBe(head);
      expect(existsSync(marker)).toBe(false);
    });
  });
});
