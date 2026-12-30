import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { openBoard, type Board, type BoardLease } from '../store.js';

const SHORT_LEASE_MS = 200;
/** Lease of the board that finishes a late task. done extends the expired lease by it, so the done step has this long. */
const DONE_LEASE_MS = 10_000;
const DEFAULT_LEASE_MS = 4 * 60 * 60 * 1000;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'board-store-'));
  // HOME and the state dir point into the temporary repository, so no real user state is read or written.
  vi.stubEnv('HOME', dir);
  vi.stubEnv('USERPROFILE', dir);
  vi.stubEnv('OMC_STATE_DIR', '');
  execFileSync('git', ['init', '--quiet'], { cwd: dir, stdio: 'pipe', windowsHide: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function openFor(leaseMs?: number): Board {
  return openBoard(dir, leaseMs === undefined ? {} : { leaseMs });
}

async function claimOk(board: Board, taskId: string, worker: string): Promise<BoardLease> {
  const result = await board.claim(taskId, worker);
  if (!result.ok) throw new Error(`claim refused: ${result.error}`);
  return { worker, token: result.claimToken };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Three failed attempts in a row: the third one blocks the task. */
async function blockTask(board: Board, taskId: string): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const lease = await claimOk(board, taskId, 'w1');
    await board.fail(taskId, lease, `attempt ${attempt} failed`);
  }
}

describe('board store', () => {
  it('a dependent task cannot be claimed until its dependency is done', async () => {
    const board = openFor();
    await board.addTask({ subject: 'first', description: 'no dependencies' });
    await board.addTask({ subject: 'second', description: 'no dependencies' });
    await board.addTask({ subject: 'third', description: 'waits for the first', depends_on: ['1'] });

    expect(await board.claim('3', 'w1')).toEqual({ ok: false, error: 'blocked_dependency', dependencies: ['1'] });

    const lease = await claimOk(board, '1', 'w1');
    expect(await board.done('1', lease, 'built')).toMatchObject({ ok: true, task: { status: 'completed' } });
    expect(await board.claim('3', 'w2')).toMatchObject({ ok: true });
  });

  it('two parallel claims give one owner', async () => {
    const board = openFor();
    await board.addTask({ subject: 'one', description: 'contested' });

    const results = await Promise.all([board.claim('1', 'w1'), board.claim('1', 'w2')]);
    const winners = results.filter((result) => result.ok);
    expect(winners).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toHaveLength(1);

    const winnerIndex = results.findIndex((result) => result.ok);
    expect((await board.getTask('1'))?.owner).toBe(['w1', 'w2'][winnerIndex]);
  });

  it('parallel adds give different numbers', async () => {
    const board = openFor();
    const tasks = await Promise.all([1, 2, 3, 4].map((n) => board.addTask({ subject: `task ${n}`, description: 'parallel' })));

    expect(tasks.map((task) => task.id).sort()).toEqual(['1', '2', '3', '4']);
  });

  it('a claim after done is refused', async () => {
    const board = openFor();
    await board.addTask({ subject: 'one', description: 'finished' });
    const lease = await claimOk(board, '1', 'w1');
    await board.done('1', lease);

    expect(await board.claim('1', 'w2')).toEqual({ ok: false, error: 'not_pending', status: 'completed' });
  });

  it('a claim after three failures is refused', async () => {
    const board = openFor();
    await board.addTask({ subject: 'one', description: 'keeps failing' });

    for (const attempt of [1, 2]) {
      const lease = await claimOk(board, '1', 'w1');
      expect(await board.fail('1', lease, `attempt ${attempt} failed`)).toMatchObject({
        ok: true,
        task: { status: 'pending', metadata: { failed_attempts: attempt } },
      });
      expect((await board.getTask('1'))?.owner).toBeUndefined();
    }

    const last = await claimOk(board, '1', 'w1');
    expect(await board.fail('1', last, 'attempt 3 failed')).toMatchObject({
      ok: true,
      task: { status: 'blocked', error: 'attempt 3 failed', metadata: { failed_attempts: 3 } },
    });
    expect(await board.claim('1', 'w2')).toEqual({ ok: false, error: 'not_pending', status: 'blocked' });
  });

  it('a verify command survives a failed attempt and a takeover', async () => {
    const board = openFor();
    await board.addTask({ subject: 'one', description: 'checked later', verify: 'npm test' });
    const first = await claimOk(board, '1', 'w1');
    expect(await board.fail('1', first, 'broke')).toMatchObject({ ok: true, task: { status: 'pending' } });

    await claimOk(board, '1', 'w2');
    expect(await board.getTask('1')).toMatchObject({
      status: 'in_progress',
      owner: 'w2',
      metadata: { verify: 'npm test', failed_attempts: 1 },
    });
  });

  it('a late done works when nobody took over', async () => {
    const board = openFor(SHORT_LEASE_MS);
    await board.addTask({ subject: 'one', description: 'slow' });
    const lease = await claimOk(board, '1', 'w1');
    await sleep(SHORT_LEASE_MS + 100);

    // The short lease has run out. done extends it by the lease of the board it is called on, so it runs on a board
    // with DONE_LEASE_MS over the same directory.
    const doneBoard = openFor(DONE_LEASE_MS);
    expect(await doneBoard.done('1', lease, 'late')).toMatchObject({
      ok: true,
      task: { status: 'completed', result: 'late' },
    });
  });

  it('the old token fails after a takeover', async () => {
    const board = openFor(SHORT_LEASE_MS);
    await board.addTask({ subject: 'one', description: 'taken over' });
    const oldLease = await claimOk(board, '1', 'w1');
    await sleep(SHORT_LEASE_MS + 100);

    const newLease = await claimOk(board, '1', 'w2');
    expect(await board.done('1', oldLease)).toEqual({ ok: false, error: 'claim_conflict' });
    expect(await board.done('1', newLease, 'mine')).toMatchObject({ ok: true, task: { status: 'completed', owner: 'w2' } });
  });

  it('three expired attempts block the task', async () => {
    const board = openFor(SHORT_LEASE_MS);
    await board.addTask({ subject: 'one', description: 'every lease runs out' });

    for (const worker of ['w1', 'w2', 'w3']) {
      await claimOk(board, '1', worker);
      await sleep(SHORT_LEASE_MS + 100);
    }

    expect(await board.claim('1', 'w4')).toEqual({ ok: false, error: 'not_pending', status: 'blocked' });
    expect(await board.getTask('1')).toMatchObject({ status: 'blocked', error: 'lease_expired', metadata: { failed_attempts: 3 } });
  });

  it('a release returns the task to pending without counting an attempt', async () => {
    const board = openFor();
    await board.addTask({ subject: 'one', description: 'handed back' });
    const lease = await claimOk(board, '1', 'w1');

    expect(await board.release('1', lease)).toMatchObject({ ok: true, task: { status: 'pending' } });
    expect((await board.getTask('1'))?.metadata?.failed_attempts).toBeUndefined();
  });

  it('a claim gets the 4 h board lease by default', async () => {
    const board = openFor();
    await board.addTask({ subject: 'one', description: 'long work' });
    const before = Date.now();
    await claimOk(board, '1', 'w1');

    const leasedUntil = Date.parse((await board.getTask('1'))?.claim?.leased_until ?? '');
    expect(leasedUntil - before).toBeGreaterThanOrEqual(DEFAULT_LEASE_MS - 1_000);
    expect(leasedUntil - before).toBeLessThanOrEqual(DEFAULT_LEASE_MS + 60_000);
  });

  it('a board tracked by git is refused', async () => {
    const board = openFor();
    await board.addTask({ subject: 'one', description: 'committed by mistake' });
    const taskFile = join(getOmcRoot(dir), 'state', 'board', 'tasks', 'task-1.json');
    execFileSync('git', ['add', '-f', '--', taskFile], { cwd: dir, stdio: 'pipe', windowsHide: true });

    expect(() => openFor()).toThrow('board_tracked_by_git');
  });

  it('a board reached through a symlink is refused when git tracks its real folder', async () => {
    const board = openFor();
    await board.addTask({ subject: 'one', description: 'committed through a link' });
    const omcRoot = getOmcRoot(dir);
    const realRoot = join(dir, 'real-omc');
    renameSync(omcRoot, realRoot);
    symlinkSync(realRoot, omcRoot);
    execFileSync('git', ['add', '-f', '--', realRoot], { cwd: dir, stdio: 'pipe', windowsHide: true });

    expect(() => openFor()).toThrow('board_tracked_by_git');
  });

  it('retry puts a blocked task back to pending and keeps its definition', async () => {
    const board = openFor();
    await board.addTask({ subject: 'base', description: 'first' });
    await board.done('1', await claimOk(board, '1', 'w1'));
    await board.addTask({ subject: 'keeps failing', description: 'the work', depends_on: ['1'], verify: 'npm test' });
    await blockTask(board, '2');
    const before = await board.getTask('2');

    const result = await board.retry('2');

    expect(result.ok).toBe(true);
    const after = await board.getTask('2');
    expect(after).toEqual({
      ...before,
      status: 'pending',
      owner: undefined,
      claim: undefined,
      error: undefined,
      metadata: { verify: 'npm test' },
      version: (before?.version ?? 0) + 1,
    });
    expect(after?.metadata).not.toHaveProperty('failed_attempts');
    expect(after?.created_at).toBe(before?.created_at);
    expect(await board.claim('2', 'w2')).toMatchObject({ ok: true, task: { status: 'in_progress', owner: 'w2' } });
  });

  it('retry is refused on every status but blocked, and on an unknown id', async () => {
    const board = openFor();
    await board.addTask({ subject: 'pending', description: '' });
    await board.addTask({ subject: 'claimed', description: '' });
    await claimOk(board, '2', 'w1');
    await board.addTask({ subject: 'finished', description: '' });
    await board.done('3', await claimOk(board, '3', 'w1'));
    await board.addTask({ subject: 'failed', description: '' });
    // Only the file holds this status: the board's own functions never write it.
    const taskFile = join(getOmcRoot(dir), 'state', 'board', 'tasks', 'task-4.json');
    writeFileSync(taskFile, JSON.stringify({ ...(await board.getTask('4')), status: 'failed' }));

    expect(await board.retry('1')).toEqual({ ok: false, error: 'not_blocked', status: 'pending' });
    expect(await board.retry('2')).toEqual({ ok: false, error: 'not_blocked', status: 'in_progress' });
    expect(await board.retry('3')).toEqual({ ok: false, error: 'not_blocked', status: 'completed' });
    expect(await board.retry('4')).toEqual({ ok: false, error: 'not_blocked', status: 'failed' });
    expect(await board.retry('9')).toEqual({ ok: false, error: 'task_not_found' });

    expect(await board.getTask('2')).toMatchObject({ status: 'in_progress', owner: 'w1' });
    expect(JSON.parse(readFileSync(taskFile, 'utf8'))).toMatchObject({ status: 'failed' });
  });

  it('a dependency that does not exist is refused', async () => {
    const board = openFor();

    await expect(board.addTask({ subject: 'orphan', description: 'd', depends_on: ['9'] })).rejects.toThrow('unknown_dependency:9');
  });
});
