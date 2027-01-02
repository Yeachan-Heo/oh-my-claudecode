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
import { continuesHead, fetchRemoteBranch, type RemoteBranchSpec } from '../remote-branch.js';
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

/** Turns off the background housekeeping git starts after a commit, fetch or merge, which could write into the repository after the test. */
function quietRepo(repo: string): void {
  git(repo, 'config', 'gc.auto', '0');
  git(repo, 'config', 'maintenance.auto', 'false');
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

const BRANCH_SWITCHED_MESSAGE = `The host's worker branch does not hold the worker's commits. On the host, run git switch omc-remote/${WORKER_ID}.`;

const NOT_ON_BRANCH_MESSAGE = `The leader's copy of the worker does not have omc-team/team-a/worker-1 checked out, so the branch was not moved. Check out omc-team/team-a/worker-1 in that copy. Or, on omc-team/team-a/worker-1, run git merge --ff-only refs/omc/remote/team-a-worker-1-0123456789abcdef to move it by hand.`;

function rewrittenMessage(commit: string): string {
  return `The leader committed ${commit} on ${BRANCH} in its copy of the worker, but it is not in the history of the host's worker branch, so the branch was not moved. If the host checked out another branch, run git switch omc-remote/${WORKER_ID} on the host. If the host holds ${commit} and its history was rewritten, run git reset --soft ${commit} on the host, then commit the result. To keep the leader's commit, run git branch ${BRANCH}-leader-${commit.slice(0, 12)} ${commit}, then run git reset --keep ${LEADER_REF} on ${BRANCH} in that copy, because that ref holds the host's commits.`;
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
  quietRepo(origin);
  base = commitFile(origin, 'base.txt', 'base\n', 'base');
  leader = join(root, 'leader');
  git(root, 'clone', '-q', origin, leader);
  quietRepo(leader);
  worktree = join(root, 'worktree');
  git(leader, 'worktree', 'add', '-q', '-b', BRANCH, worktree, base);
  hostRepo = join(root, 'host');
  git(root, 'clone', '-q', origin, hostRepo);
  quietRepo(hostRepo);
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

describe('continuesHead', () => {
  it('is true for the same commit and its descendants, and false for an older commit or one on another line', async () => {
    const older = commitFile(leader, 'a.txt', 'a\n', 'older');
    const newer = commitFile(leader, 'b.txt', 'b\n', 'newer');
    git(leader, 'checkout', '-q', '-b', 'sibling', older);
    const sibling = commitFile(leader, 'c.txt', 'c\n', 'sibling');

    expect(await continuesHead(leader, older, older)).toBe(true);
    expect(await continuesHead(leader, older, newer)).toBe(true);
    expect(await continuesHead(leader, newer, older)).toBe(false);
    expect(await continuesHead(leader, newer, sibling)).toBe(false);
  });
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

  it('takes the head the leader already holds for the worker without asking the host', async () => {
    const head = hostCommit('one\n');
    await fetchRemoteBranch(specOf(null), head);
    transferMock.mockClear();

    expect(await fetchRemoteBranch(specOf(head), head)).toEqual({ fetched_head: head });
    expect(transferMock).not.toHaveBeenCalled();
  });

  it('asks the host for a commit the leader has on another branch, and does not move the worker branch to it', async () => {
    const other = commitFile(leader, 'other.txt', 'other\n', 'work on another branch');
    transferMock.mockResolvedValueOnce({ event: 'file', missing: true, head: base });
    const save = vi.fn(async (_head: string): Promise<void> => {});

    expect(await fetchRemoteBranch(specOf(null, save), other)).toEqual({
      fetched_head: null,
      error: { code: 'remote_branch_switched', message: BRANCH_SWITCHED_MESSAGE },
    });
    expect(transferMock).toHaveBeenCalledTimes(1);
    expect(save).not.toHaveBeenCalled();
    expect(git(leader, 'rev-parse', BRANCH)).toBe(base);
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(base);
  });

  it('takes the head the host reported when the host committed again before the bundle, and keeps the leader ref at that head', async () => {
    const reported = hostCommit('one\n');
    transferMock.mockImplementationOnce(async (host, request, options) => {
      hostCommit('two\n');
      const reply = await serveBundle(host, request, options);
      if (reply.event !== 'file') throw new Error('the test host sends a bundle');
      return { ...reply, head: reported };
    });
    const save = vi.fn(async (_head: string): Promise<void> => {});

    expect(await fetchRemoteBranch(specOf(null, save), reported)).toEqual({ fetched_head: reported });

    expect(git(leader, 'rev-parse', LEADER_REF)).toBe(reported);
    expect(git(leader, 'rev-parse', BRANCH)).toBe(reported);
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(reported);
    expect(save).toHaveBeenCalledWith(reported);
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

  it('takes the base as the head of a worker with no commit of its own, and sets the leader ref to it, when the host reports it missing', async () => {
    // The host's branch is at the base and holds nothing after it, so the bundle is missing; the base is in the leader, and no ref is set yet.
    transferMock.mockResolvedValueOnce({ event: 'file', missing: true, head: base });
    const save = vi.fn(async (_head: string): Promise<void> => {});

    expect(await fetchRemoteBranch(specOf(null, save), base)).toEqual({ fetched_head: base });

    expect(transferMock).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(base);
    expect(git(leader, 'rev-parse', LEADER_REF)).toBe(base);
    expect(git(leader, 'rev-parse', BRANCH)).toBe(base);
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(base);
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

  it('reports a commit the leader made on the worker branch, and does not say the host sent it', async () => {
    const own = commitFile(worktree, 'leader.txt', 'leader\n', 'leader work');
    const head = hostCommit('one\n');
    const save = vi.fn(async (_head: string): Promise<void> => {});
    expect(() => git(hostRepo, 'cat-file', '-e', own)).toThrow();

    const result = await fetchRemoteBranch(specOf(null, save), head);

    expect(result.fetched_head).toBe(head);
    expect(result.error?.code).toBe('remote_history_rewritten');
    expect(result.error?.message).not.toContain('already sent');
    expect(result.error?.message).toBe(rewrittenMessage(own));
    expect(save).toHaveBeenCalledWith(head);
    expect(git(leader, 'rev-parse', BRANCH)).toBe(own);
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(own);
  });

  it('keeps a leader commit on the branch the message names, and the next fetch moves the worker branch', async () => {
    const own = commitFile(worktree, 'leader.txt', 'leader\n', 'leader work');
    const head = hostCommit('one\n');
    const result = await fetchRemoteBranch(specOf(null), head);
    const keep = `git branch ${BRANCH}-leader-${own.slice(0, 12)} ${own}`;
    const reset = `git reset --keep ${LEADER_REF}`;

    expect(result).toEqual({ fetched_head: head, error: { code: 'remote_history_rewritten', message: rewrittenMessage(own) } });
    expect(result.error?.message).toContain(keep);
    expect(result.error?.message).toContain(reset);
    for (const command of [keep, reset]) git(worktree, ...command.split(' ').slice(1));
    expect(git(leader, 'rev-parse', `${BRANCH}-leader-${own.slice(0, 12)}`)).toBe(own);
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(head);

    const next = hostCommit('two\n');
    expect(await fetchRemoteBranch(specOf(head), next)).toEqual({ fetched_head: next });
    expect(git(leader, 'rev-parse', BRANCH)).toBe(next);
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(next);
    expect(git(leader, 'rev-parse', `${BRANCH}-leader-${own.slice(0, 12)}`)).toBe(own);
  });

  it('names the kept branch by commit, so two rewrites in a row keep both leader commits', async () => {
    const firstOwn = commitFile(worktree, 'leader.txt', 'leader one\n', 'leader work one');
    const head = hostCommit('one\n');
    const first = await fetchRemoteBranch(specOf(null), head);
    expect(first.error?.message).toBe(rewrittenMessage(firstOwn));
    const firstKeep = `${BRANCH}-leader-${firstOwn.slice(0, 12)}`;
    git(worktree, 'branch', firstKeep, firstOwn);
    git(worktree, 'reset', '--keep', LEADER_REF);

    const secondOwn = commitFile(worktree, 'leader.txt', 'leader two\n', 'leader work two');
    const next = hostCommit('two\n');
    const second = await fetchRemoteBranch(specOf(head), next);
    expect(second).toEqual({ fetched_head: next, error: { code: 'remote_history_rewritten', message: rewrittenMessage(secondOwn) } });
    const secondKeep = `${BRANCH}-leader-${secondOwn.slice(0, 12)}`;
    expect(secondKeep).not.toBe(firstKeep);
    expect(second.error?.message).toContain(`git branch ${secondKeep} ${secondOwn}`);
    git(worktree, 'branch', secondKeep, secondOwn);
    git(worktree, 'reset', '--keep', LEADER_REF);

    expect(git(leader, 'rev-parse', firstKeep)).toBe(firstOwn);
    expect(git(leader, 'rev-parse', secondKeep)).toBe(secondOwn);
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(next);
    expect(git(leader, 'rev-parse', BRANCH)).toBe(next);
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
    expect(result.error?.message).toMatch(/^The branch was not moved \([\s\S]+\)\. /);
    expect(result.error?.message).toContain(`In the leader's copy of the worker, fix what stops git merge --ff-only ${LEADER_REF} on ${BRANCH}.`);
    expect(result.error?.message).toContain('work.txt');
    expect(save).toHaveBeenCalledWith(head);
    expect(git(leader, 'rev-parse', BRANCH)).toBe(base);
  });

  it('does not move another branch that the leader copy has checked out, and reports the worker branch to check out', async () => {
    const head = hostCommit('one\n');
    git(worktree, 'checkout', '-q', '-b', 'other');
    const save = vi.fn(async (_head: string): Promise<void> => {});

    expect(await fetchRemoteBranch(specOf(null, save), head)).toEqual({
      fetched_head: head,
      error: { code: 'remote_merge_failed', message: NOT_ON_BRANCH_MESSAGE },
    });
    expect(save).toHaveBeenCalledWith(head);
    expect(git(leader, 'rev-parse', LEADER_REF)).toBe(head);
    expect(git(leader, 'rev-parse', BRANCH)).toBe(base);
    expect(git(worktree, 'symbolic-ref', '-q', 'HEAD')).toBe('refs/heads/other');
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(base);
    expect(git(worktree, 'rev-parse', 'other')).toBe(base);
  });

  it('does not move a detached leader copy, and reports the worker branch to check out', async () => {
    const head = hostCommit('one\n');
    git(worktree, 'checkout', '-q', '--detach');
    const save = vi.fn(async (_head: string): Promise<void> => {});

    expect(await fetchRemoteBranch(specOf(null, save), head)).toEqual({
      fetched_head: head,
      error: { code: 'remote_merge_failed', message: NOT_ON_BRANCH_MESSAGE },
    });
    expect(save).toHaveBeenCalledWith(head);
    expect(git(leader, 'rev-parse', LEADER_REF)).toBe(head);
    expect(git(leader, 'rev-parse', BRANCH)).toBe(base);
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(base);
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
