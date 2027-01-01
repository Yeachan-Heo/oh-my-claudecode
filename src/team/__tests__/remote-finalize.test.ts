/**
 * Tests of the stop and the cleanup of a remote worker on the leader: parkRemoteWorker keeps the host's copy, and finalizeRemoteWorker
 * fetches the work before the host removes the copy. The ssh transfer, the branch fetch, the bridge sync and the host registry are
 * replaced; remote.json and remote-link.json are real files in a temporary directory.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { RemoteError } from '../../../scripts/lib/remote-runs.mjs';
import { syncRemoteWorker } from '../remote-bridge.js';
import { fetchRemoteBranch, type RemoteBranchErrorCode } from '../remote-branch.js';
import { finalizeRemoteWorker, parkRemoteWorker, remoteSpecPath, writeRemoteSpec } from '../remote-launch.js';
import { readRemoteLink, writeRemoteLink, type RemoteLinkRecord } from '../remote-link.js';
import { remoteWorkerId, type RemoteLaunchSpec } from '../remote-protocol.js';
import { transfer, type TransferReply } from '../remote-transfer.js';
import { absPath, TeamPaths } from '../state-paths.js';
import type { WorkerInfo } from '../types.js';
import { loadSshHosts, type SshHost } from '../../lib/ssh-hosts.js';

vi.mock('../remote-transfer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../remote-transfer.js')>();
  return { ...actual, transfer: vi.fn() };
});
vi.mock('../remote-branch.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../remote-branch.js')>();
  return { ...actual, fetchRemoteBranch: vi.fn() };
});
vi.mock('../remote-bridge.js', () => ({ syncRemoteWorker: vi.fn() }));
vi.mock('../../lib/ssh-hosts.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/ssh-hosts.js')>();
  return { ...actual, loadSshHosts: vi.fn() };
});

const TEAM = 'finalize-team';
const WORKER = 'worker-1';
const WORKER_ID = remoteWorkerId(TEAM, WORKER, 'instance-finalize');
const HOST_ID = '6f1c2b3a-0000-4000-8000-000000000004';
/** The repository path on the host. It does not exist on the leader, so the leader must never use it. */
const HOST_REPO = '/srv/app';
const OLD_HEAD = 'b'.repeat(40);
const NEW_HEAD = 'c'.repeat(40);
const HOST: SshHost = { name: 'build', host: 'build.example', scope: 'user' };

let cwd = '';
let steps: string[] = [];
let worker: WorkerInfo;

beforeEach(() => {
  cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-remote-finalize-')));
  execFileSync('git', ['init', '-q'], { cwd });
  mkdirSync(absPath(cwd, TeamPaths.workerDir(TEAM, WORKER)), { recursive: true });
  writeRemoteSpec(remoteSpecPath(cwd, TEAM, WORKER), spec());
  worker = {
    name: WORKER,
    index: 1,
    role: 'executor',
    assigned_tasks: [],
    worktree_path: join(cwd, 'wt'),
    worktree_branch: `omc-team/${TEAM}/${WORKER}`,
    remote: { host: 'build', workspace: '/srv/app', worker_id: WORKER_ID },
  };
  steps = [];
  vi.mocked(loadSshHosts).mockReturnValue([HOST]);
  vi.mocked(syncRemoteWorker).mockImplementation(async () => {
    steps.push('sync');
    return 0;
  });
  fetchAnswers();
});

afterEach(() => {
  vi.clearAllMocks();
  rmSync(cwd, { recursive: true, force: true });
});

function spec(): RemoteLaunchSpec {
  return {
    host: 'build',
    host_id: HOST_ID,
    repo: HOST_REPO,
    team: TEAM,
    worker: WORKER,
    worker_id: WORKER_ID,
    agent: 'claude',
    model: null,
    effort: null,
    role: null,
    base_commit: OLD_HEAD,
  };
}

function context(): { teamName: string; cwd: string } {
  return { teamName: TEAM, cwd };
}

function stopped(extra: Partial<TransferReply> = {}): TransferReply {
  return { event: 'stopped', ...extra };
}

function state(run: number, head: string): TransferReply {
  return { event: 'state', alive: false, drained: true, run, head };
}

/** Answers the host in turn: stop requests by their mode, state requests from `states`. Each step is recorded in `steps`. */
function hostReplies(replies: {
  keep?: TransferReply;
  remove?: TransferReply;
  states?: TransferReply[];
  /** Makes the removal request fail as a lost reply: the host may have removed the copy. */
  removeLost?: boolean;
  /** Runs when the removal request is sent, before its reply. */
  onRemove?: () => Promise<void>;
}): void {
  const states = [...(replies.states ?? [])];
  vi.mocked(transfer).mockImplementation(async (_host, request) => {
    if (request.op === 'worker_state') {
      steps.push('state');
      return states.shift() ?? { event: 'error', code: 'unexpected_state_request' };
    }
    if (request.mode === 'keep') {
      steps.push('keep');
      return replies.keep ?? stopped();
    }
    steps.push(request.fetched_head === undefined ? 'remove' : `remove:${String(request.fetched_head)}`);
    await replies.onRemove?.();
    if (replies.removeLost === true) throw new Error('the reply to the removal was lost');
    return replies.remove ?? stopped();
  });
}

function fetchAnswers(error?: { code: RemoteBranchErrorCode; message: string }): void {
  vi.mocked(fetchRemoteBranch).mockImplementation(async (_spec, head) => {
    steps.push('fetch');
    return error === undefined ? { fetched_head: head } : { fetched_head: head, error };
  });
}

function syncFails(error: Error): void {
  vi.mocked(syncRemoteWorker).mockImplementation(async () => {
    steps.push('sync');
    throw error;
  });
}

function writeLink(fetchedHead: string | null, extra: Partial<RemoteLinkRecord> = {}): Promise<void> {
  const record: RemoteLinkRecord = {
    host: 'build',
    state: 'ended',
    since: '2027-01-01T00:00:00.000Z',
    launch_attempt_id: 'attempt-1',
    fetched_head: fetchedHead,
    last_error: null,
    ...extra,
  };
  return writeRemoteLink(TEAM, WORKER, cwd, record);
}

describe('parkRemoteWorker', () => {
  it('stops the agent with mode keep and reports a worker the host does not know', async () => {
    hostReplies({ keep: stopped({ missing: true }) });

    expect(await parkRemoteWorker(worker, context())).toEqual({ missing: true });
    expect(vi.mocked(transfer).mock.calls[0]?.[1]).toEqual({ op: 'worker_stop', worker_id: WORKER_ID, mode: 'keep' });
  });

  it('throws when the host does not confirm the stop', async () => {
    hostReplies({ keep: { event: 'error', code: 'worker_stop_unverified' } });

    await expect(parkRemoteWorker(worker, context())).rejects.toThrow('refused the stop of the worker: worker_stop_unverified');
  });
});

describe('finalizeRemoteWorker', () => {
  it('stops, syncs, fetches, and only then removes the copy with the fetched head', async () => {
    hostReplies({ states: [state(1, OLD_HEAD), state(1, NEW_HEAD)] });
    await writeLink(OLD_HEAD);

    expect(await finalizeRemoteWorker(worker, context())).toEqual({ outcome: 'removed', warnings: [] });
    expect(steps).toEqual(['keep', 'state', 'sync', 'state', 'fetch', `remove:${NEW_HEAD}`]);
    expect(vi.mocked(syncRemoteWorker)).toHaveBeenCalledWith(remoteSpecPath(cwd, TEAM, WORKER), {
      cwd,
      untilDrained: true,
      timeoutMs: 60_000,
    });
    expect(vi.mocked(fetchRemoteBranch)).toHaveBeenCalledWith(
      expect.objectContaining({
        host: HOST,
        workerId: WORKER_ID,
        repo: cwd,
        worktree: join(cwd, 'wt'),
        branch: `omc-team/${TEAM}/${WORKER}`,
        fetchedHead: OLD_HEAD,
      }),
      NEW_HEAD,
    );
  });

  it('warns once with the reason of a verdict that is both refused and dropped', async () => {
    hostReplies({ states: [state(1, OLD_HEAD), state(1, OLD_HEAD)] });
    await writeLink(null, {
      rejected_verdicts: [{ path: 'out/verdict.json', sha256: 'd'.repeat(64), reason: 'the merge failed' }],
      dropped_verdicts: [{ path: 'out/verdict.json', sha256: 'e'.repeat(64), reason: 'the merge failed' }],
    });

    expect(await finalizeRemoteWorker(worker, context())).toEqual({
      outcome: 'removed',
      warnings: [`The verdict of ${WORKER} was not stored: out/verdict.json: the merge failed`],
    });
  });

  it('warns with the reason of a verdict the host drained without sending its bytes', async () => {
    const reason = 'workers/worker-1/verdict-1-attempt-1.json was dropped: the host drained without sending its bytes';
    hostReplies({ states: [state(1, OLD_HEAD), state(1, OLD_HEAD)] });
    await writeLink(null, {
      dropped_verdicts: [{ path: 'workers/worker-1/verdict-1-attempt-1.json', sha256: 'e'.repeat(64), reason }],
    });

    expect(await finalizeRemoteWorker(worker, context())).toEqual({
      outcome: 'removed',
      warnings: [`The verdict of ${WORKER} was not stored: ${reason}`],
    });
  });

  it('gives no verdict warning for a live worker that the leader closed', async () => {
    hostReplies({ states: [state(1, OLD_HEAD), state(1, OLD_HEAD)] });
    await writeLink(OLD_HEAD, { last_error: 'terminated' });

    expect(await finalizeRemoteWorker(worker, context())).toEqual({ outcome: 'removed', warnings: [] });
  });

  it('warns with the refused verdict of a failed merge, even when the commit warning has the same text', async () => {
    hostReplies({ states: [state(1, NEW_HEAD), state(1, NEW_HEAD)] });
    fetchAnswers({ code: 'remote_merge_failed', message: 'the merge failed' });
    await writeLink(OLD_HEAD, {
      rejected_verdicts: [{ path: 'out/verdict.json', sha256: 'd'.repeat(64), reason: 'the merge failed' }],
    });

    expect(await finalizeRemoteWorker(worker, context())).toEqual({
      outcome: 'removed',
      warnings: [
        `The commits of ${WORKER} are kept in refs/omc/remote/${WORKER_ID}: the merge failed`,
        `The verdict of ${WORKER} was not stored: out/verdict.json: the merge failed`,
      ],
    });
  });

  it('gives no verdict warning for the start error of a worker that never ran', async () => {
    hostReplies({ states: [state(0, OLD_HEAD)] });
    await writeLink(null, { last_error: 'the host did not answer' });

    expect(await finalizeRemoteWorker(worker, context())).toEqual({ outcome: 'removed', warnings: [] });
  });

  it('does not remove the copy when the head cannot be fetched', async () => {
    hostReplies({ states: [state(1, NEW_HEAD), state(1, NEW_HEAD)] });
    fetchAnswers({ code: 'remote_result_not_fetched', message: 'the host did not answer' });
    await writeLink(null);

    await expect(finalizeRemoteWorker(worker, context())).rejects.toThrow(
      'worker_remote_cleanup_failed: the host did not answer',
    );
    expect(steps).toEqual(['keep', 'state', 'sync', 'state', 'fetch']);
  });

  it('does not remove the copy when the branch on the host was switched', async () => {
    hostReplies({ states: [state(1, NEW_HEAD), state(1, NEW_HEAD)] });
    fetchAnswers({ code: 'remote_branch_switched', message: 'another branch is checked out' });
    await writeLink(null);

    await expect(finalizeRemoteWorker(worker, context())).rejects.toThrow('worker_remote_cleanup_failed:');
    expect(steps).toEqual(['keep', 'state', 'sync', 'state', 'fetch']);
  });

  it('does not remove the copy when the sync fails', async () => {
    hostReplies({ states: [state(1, OLD_HEAD)] });
    syncFails(new Error('the connection was lost'));
    await writeLink(OLD_HEAD);

    await expect(finalizeRemoteWorker(worker, context())).rejects.toThrow(
      'worker_remote_cleanup_failed: the connection was lost',
    );
    expect(steps).toEqual(['keep', 'state', 'sync']);
  });

  it('does not remove the copy when the host does not confirm the stop', async () => {
    hostReplies({ keep: { event: 'error', code: 'worker_stop_unverified' } });

    await expect(finalizeRemoteWorker(worker, context())).rejects.toThrow('worker_remote_cleanup_failed:');
    expect(steps).toEqual(['keep']);
  });

  it('does not remove the copy when the host state cannot be read', async () => {
    hostReplies({ states: [{ event: 'error', code: 'worker_state_unavailable' }] });

    await expect(finalizeRemoteWorker(worker, context())).rejects.toThrow('worker_remote_cleanup_failed:');
    expect(steps).toEqual(['keep', 'state']);
  });

  it('reports a copy the host keeps as a result with its reason and path, not as an error', async () => {
    hostReplies({
      states: [state(1, NEW_HEAD), state(1, NEW_HEAD)],
      remove: stopped({ kept: '/srv/app/.omc/workers/worker-1', reason: 'dirty' }),
    });
    await writeLink(NEW_HEAD);

    expect(await finalizeRemoteWorker(worker, context())).toEqual({
      outcome: 'kept',
      reason: 'dirty',
      path: '/srv/app/.omc/workers/worker-1',
      warnings: [],
    });
  });

  it('removes a prepared copy that never ran, with its base commit as the fetched head and no link', async () => {
    hostReplies({ states: [state(0, OLD_HEAD)] });

    expect(await finalizeRemoteWorker(worker, context())).toEqual({ outcome: 'removed', warnings: [] });
    expect(steps).toEqual(['keep', 'state', `remove:${OLD_HEAD}`]);
    expect(vi.mocked(syncRemoteWorker)).not.toHaveBeenCalled();
    expect(vi.mocked(fetchRemoteBranch)).not.toHaveBeenCalled();
  });

  it('does not remove a worker that never ran when its head is not the base commit and the leader has no link', async () => {
    hostReplies({ states: [state(0, NEW_HEAD)] });

    await expect(finalizeRemoteWorker(worker, context())).rejects.toThrow('worker_remote_cleanup_failed:');
    expect(steps).toEqual(['keep', 'state']);
  });

  it('fetches the head of a worker that has run but made no commit', async () => {
    hostReplies({ states: [state(1, OLD_HEAD), state(1, OLD_HEAD)] });
    await writeLink(OLD_HEAD);

    expect(await finalizeRemoteWorker(worker, context())).toEqual({ outcome: 'removed', warnings: [] });
    expect(steps).toEqual(['keep', 'state', 'sync', 'state', 'fetch', `remove:${OLD_HEAD}`]);
  });

  it.each(['remote_history_rewritten', 'remote_merge_failed'] as const)(
    'removes the copy after %s and names the ref that keeps the commits',
    async (code) => {
      hostReplies({ states: [state(1, NEW_HEAD), state(1, NEW_HEAD)] });
      fetchAnswers({ code, message: 'the history changed' });
      await writeLink(OLD_HEAD);

      expect(await finalizeRemoteWorker(worker, context())).toEqual({
        outcome: 'removed',
        warnings: [`The commits of ${WORKER} are kept in refs/omc/remote/${WORKER_ID}: the history changed`],
      });
      expect(steps[steps.length - 1]).toBe(`remove:${NEW_HEAD}`);
    },
  );

  it('throws when the host does not know the worker and the leader has a link, with the code, the host, the previous grant and the copy directory', async () => {
    hostReplies({ keep: stopped({ missing: true }) });
    await writeLink(OLD_HEAD);

    const error = await finalizeRemoteWorker(worker, context()).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(RemoteError);
    expect(error).toMatchObject({ code: 'worker_unknown_to_host' });
    expect((error as Error).message).toMatch(
      /^worker_remote_cleanup_failed: build has no copy of worker-1 under the current grant.*previous grant, in remote-workers\/.* on build\. Nothing was removed there\.$/,
    );
    expect((error as Error).message).toContain(`remote-workers/${WORKER_ID}`);
    expect(steps).toEqual(['keep']);
  });

  it('keeps the code of a host refusal on the error, and uses the cleanup code for an error without one', async () => {
    hostReplies({ keep: { event: 'error', code: 'worker_stop_unverified' } });
    const refused = await finalizeRemoteWorker(worker, context()).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(refused).toMatchObject({ code: 'worker_stop_unverified' });
    expect((refused as Error).message).toMatch(/^worker_remote_cleanup_failed: /);

    vi.mocked(transfer).mockRejectedValueOnce(new Error('the connection was lost'));
    const lost = await finalizeRemoteWorker(worker, context()).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(lost).toMatchObject({ code: 'worker_remote_cleanup_failed' });
    expect((lost as Error).message).toBe('worker_remote_cleanup_failed: the connection was lost');
  });

  it('removes the link record with the copy, so a second cleanup does not warn', async () => {
    hostReplies({ states: [state(1, NEW_HEAD), state(1, NEW_HEAD)] });
    await writeLink(OLD_HEAD);

    expect(await finalizeRemoteWorker(worker, context())).toEqual({ outcome: 'removed', warnings: [] });
    expect(await readRemoteLink(TEAM, WORKER, cwd)).toBeNull();

    hostReplies({ keep: stopped({ missing: true }) });
    expect(await finalizeRemoteWorker(worker, context())).toEqual({ outcome: 'missing', warnings: [] });
  });

  it('finishes cleanly when the host does not know the worker and the leader has no link', async () => {
    hostReplies({ keep: stopped({ missing: true }) });

    expect(await finalizeRemoteWorker(worker, context())).toEqual({ outcome: 'missing', warnings: [] });
    expect(steps).toEqual(['keep']);
  });

  it('does not remove the copy when the host has work and the leader has no link', async () => {
    hostReplies({ states: [state(1, NEW_HEAD), state(1, NEW_HEAD)] });

    await expect(finalizeRemoteWorker(worker, context())).rejects.toThrow('worker_remote_cleanup_failed:');
    expect(steps).toEqual(['keep', 'state', 'sync', 'state']);
  });

  it('names each verdict whose path differs even when the reason is the same', async () => {
    hostReplies({ states: [state(1, OLD_HEAD), state(1, OLD_HEAD)] });
    await writeLink(null, {
      rejected_verdicts: [
        { path: 'out/a.json', sha256: 'd'.repeat(64), reason: 'the merge failed' },
        { path: 'out/b.json', sha256: 'e'.repeat(64), reason: 'the merge failed' },
      ],
    });

    expect(await finalizeRemoteWorker(worker, context())).toEqual({
      outcome: 'removed',
      warnings: [
        `The verdict of ${WORKER} was not stored: out/a.json: the merge failed`,
        `The verdict of ${WORKER} was not stored: out/b.json: the merge failed`,
      ],
    });
  });

  it('warns with the refused verdict of a worker that never ran', async () => {
    hostReplies({ states: [state(0, OLD_HEAD)] });
    await writeLink(null, {
      last_error: 'the host did not answer',
      rejected_verdicts: [{ path: 'out/verdict.json', sha256: 'd'.repeat(64), reason: 'the merge failed' }],
    });

    expect(await finalizeRemoteWorker(worker, context())).toEqual({
      outcome: 'removed',
      warnings: [`The verdict of ${WORKER} was not stored: out/verdict.json: the merge failed`],
    });
  });

  it('names the verdicts that were not stored in the message of a failed cleanup', async () => {
    hostReplies({ states: [state(1, NEW_HEAD), state(1, NEW_HEAD)] });
    fetchAnswers({ code: 'remote_result_not_fetched', message: 'the host did not answer' });
    await writeLink(null, {
      rejected_verdicts: [{ path: 'out/verdict.json', sha256: 'd'.repeat(64), reason: 'the merge failed' }],
    });

    await expect(finalizeRemoteWorker(worker, context())).rejects.toThrow(
      `worker_remote_cleanup_failed: the host did not answer\nThe verdict of ${WORKER} was not stored: out/verdict.json: the merge failed`,
    );
  });

  it('keeps the mark of a removal whose reply was lost, and the next cleanup removes the record without an error', async () => {
    let markAtRemoval: boolean | undefined;
    hostReplies({
      states: [state(1, NEW_HEAD), state(1, NEW_HEAD)],
      removeLost: true,
      onRemove: async () => {
        markAtRemoval = (await readRemoteLink(TEAM, WORKER, cwd))?.removal_requested;
      },
    });
    await writeLink(NEW_HEAD);

    await expect(finalizeRemoteWorker(worker, context())).rejects.toThrow('the reply to the removal was lost');
    expect(markAtRemoval).toBe(true);
    expect((await readRemoteLink(TEAM, WORKER, cwd))?.removal_requested).toBe(true);

    hostReplies({ keep: stopped({ missing: true }) });
    expect(await finalizeRemoteWorker(worker, context())).toEqual({
      outcome: 'removed',
      warnings: [
        `Any commits fetched from ${HOST.name} are kept in refs/omc/remote/${WORKER_ID}.`,
        `The removal of ${WORKER} was not confirmed. Check remote-workers/${WORKER_ID} on ${HOST.name} for a leftover copy.`,
      ],
    });
    expect(await readRemoteLink(TEAM, WORKER, cwd)).toBeNull();
  });

  it('names the commits, the leftover copy and the refused verdicts after a rewritten history and a lost removal reply', async () => {
    hostReplies({ states: [state(1, NEW_HEAD), state(1, NEW_HEAD)], removeLost: true });
    fetchAnswers({ code: 'remote_history_rewritten', message: 'the history changed' });
    await writeLink(OLD_HEAD, {
      rejected_verdicts: [{ path: 'out/verdict.json', sha256: 'd'.repeat(64), reason: 'the merge failed' }],
    });

    await expect(finalizeRemoteWorker(worker, context())).rejects.toThrow('the reply to the removal was lost');
    expect((await readRemoteLink(TEAM, WORKER, cwd))?.removal_requested).toBe(true);

    hostReplies({ keep: stopped({ missing: true }) });
    expect(await finalizeRemoteWorker(worker, context())).toEqual({
      outcome: 'removed',
      warnings: [
        `The verdict of ${WORKER} was not stored: out/verdict.json: the merge failed`,
        `Any commits fetched from ${HOST.name} are kept in refs/omc/remote/${WORKER_ID}.`,
        `The removal of ${WORKER} was not confirmed. Check remote-workers/${WORKER_ID} on ${HOST.name} for a leftover copy.`,
      ],
    });
    expect(await readRemoteLink(TEAM, WORKER, cwd)).toBeNull();
  });

  it('does not take a damaged link record for a missing one', async () => {
    hostReplies({ keep: stopped({ missing: true }) });
    writeFileSync(join(absPath(cwd, TeamPaths.workerDir(TEAM, WORKER)), 'remote-link.json'), '{"state":"reconnecting"', 'utf8');

    const error = await finalizeRemoteWorker(worker, context()).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toMatchObject({ code: 'worker_unknown_to_host' });
    expect((error as Error).message).toContain(
      `The link record of ${WORKER} is unreadable: ${join(absPath(cwd, TeamPaths.workerDir(TEAM, WORKER)), 'remote-link.json')}`,
    );
    expect(steps).toEqual(['keep']);
  });

  it('saves the fetched head on the record as it is then, not as it was read before the fetch', async () => {
    hostReplies({
      states: [state(1, OLD_HEAD), state(1, NEW_HEAD)],
      remove: stopped({ kept: '/srv/app/.omc/workers/worker-1', reason: 'dirty' }),
    });
    await writeLink(OLD_HEAD);
    vi.mocked(fetchRemoteBranch).mockImplementationOnce(async (spec, head) => {
      steps.push('fetch');
      await writeLink(OLD_HEAD, {
        dropped_verdicts: [{ path: 'out/late.json', sha256: 'f'.repeat(64), reason: 'the host drained without its bytes' }],
      });
      await spec.saveFetchedHead(head);
      return { fetched_head: head };
    });

    await finalizeRemoteWorker(worker, context());

    expect(await readRemoteLink(TEAM, WORKER, cwd)).toMatchObject({
      fetched_head: NEW_HEAD,
      dropped_verdicts: [{ path: 'out/late.json', sha256: 'f'.repeat(64), reason: 'the host drained without its bytes' }],
    });
  });
});
