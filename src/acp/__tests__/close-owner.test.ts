/**
 * `omc acp close` on the record of a crashed run whose pid may belong to another process by now. The start identity of the pid is a mock:
 * the real one needs `ps`, which a sandbox can refuse.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { getProcessStartIdentitySync } from '../../platform/process-utils.js';
import { readSession, saveSession } from '../registry.js';
import { deadPid, projectWithAlias, runAcp, useAcpEnv } from './support.js';

vi.mock('../../platform/process-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../platform/process-utils.js')>()),
  getProcessStartIdentitySync: vi.fn(),
}));

const ID = 'acp-crashed';
const OLD = '2000-01-01T00:00:00.000Z';

/** A running one-shot record owned by the pid of this process, which has the start identity `now`. */
function crashedRun(claim: string | undefined, now: string | null, resumed = false): string {
  const { cwd } = projectWithAlias(['--mode', 'pong']);
  const dir = join(getOmcRoot(cwd), 'state', 'acp');
  mkdirSync(dir, { recursive: true });
  vi.mocked(getProcessStartIdentitySync).mockReturnValue(now);
  saveSession({
    id: ID, alias: 'stub', cwd, mode: 'run', status: 'running', ownerPid: process.pid, createdAt: OLD, updatedAt: OLD,
    ...(resumed ? { controlEndpoint: join(dir, 'gone.sock') } : {}),
  });
  if (claim !== undefined) writeFileSync(join(dir, `${ID}.claim`), claim);
  return cwd;
}

const claimOf = (startedAt: string | null, pid = process.pid): string => JSON.stringify({ pid, startedAt });

describe('omc acp close and the owner of a run', () => {
  useAcpEnv();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([['one-shot', false], ['resumed', true]])('closes a %s run when its pid belongs to another process', async (_name, resumed) => {
    const cwd = crashedRun(claimOf('first'), 'second', resumed);
    expect(await runAcp(['close', '--cwd', cwd])).toEqual([`closed ${ID}`]);
    expect(process.exitCode).toBeUndefined();
  });

  it.each([
    ['the owner still runs', claimOf('first'), 'first'],
    ['the start of the pid cannot be read', claimOf('first'), null],
    ['the claim holds no start', claimOf(null), 'second'],
    ['there is no claim', undefined, 'second'],
    ['the claim is empty', '', 'second'],
  ])('keeps the run open with a warning and asks to check the pid when %s', async (_name, claim, now) => {
    const cwd = crashedRun(claim, now);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await runAcp(['close', '--cwd', cwd])).toEqual([]);
    expect(process.exitCode).toBeUndefined();
    expect(error.mock.calls.flat().join('\n')).toContain('check first that the pid still belongs to omc');
    expect(readSession(cwd, ID)?.status).toBe('running');
  });

  it('keeps the run open when the claim names another pid, also one that is gone', async () => {
    const cwd = crashedRun(claimOf('first', await deadPid()), 'second');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await runAcp(['close', '--cwd', cwd]);
    expect(process.exitCode).toBeUndefined();
    expect(readSession(cwd, ID)?.status).toBe('running');
  });

  it('keeps a live team worker open and says how to end the worker', async () => {
    const cwd = crashedRun(undefined, 'first');
    saveSession({ ...readSession(cwd, ID)!, team_worker: 'demo/worker-1' });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await runAcp(['close', ID, '--cwd', cwd]);
    expect(process.exitCode).toBeUndefined();
    const message = error.mock.calls.flat().join('\n');
    expect(message).toContain('team worker demo/worker-1: Ctrl-C in its pane ends its turn, and Ctrl-C without a turn ends the worker');
    expect(message).toContain('check that the pid still belongs to omc');
    expect(readSession(cwd, ID)?.status).toBe('running');
  });

  it('exits 1 with --strict when the run is still going, and leaves the record running', async () => {
    const cwd = crashedRun(claimOf('first'), 'first');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await runAcp(['close', ID, '--strict', '--cwd', cwd])).toEqual([]);
    expect(process.exitCode).toBe(1);
    expect(error.mock.calls.flat().join('\n')).toContain(`${ID} is not closed: its run is still going`);
    expect(readSession(cwd, ID)?.status).toBe('running');
  });

  it('closes a resumed run whose live owner does not take the cancel, and says so', async () => {
    const cwd = crashedRun(claimOf('first'), 'first', true);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await runAcp(['close', '--cwd', cwd]);
    expect(process.exitCode).toBe(1);
    expect(error.mock.calls.flat().join('\n')).toContain('did not take the cancel');
    expect(readSession(cwd, ID)?.status).toBe('closed');
  });
});
