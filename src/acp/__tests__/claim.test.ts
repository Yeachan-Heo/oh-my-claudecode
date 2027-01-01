/**
 * The claim of a session turn, on every platform: a live owner blocks the claim, while a dead pid (in the JSON format or as a bare
 * number, the format before start identities) and an empty claim are taken over. test-windows runs this file on windows-2022.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { getProcessStartIdentitySync } from '../../platform/process-utils.js';
import { claimSessionTurn } from '../registry.js';
import { deadPid } from './support.js';

const ID = 'acp-claim-1';

describe('session turn claim (every platform)', () => {
  let cwd = '';
  let dir = '';
  let claim = '';
  const stateDir = process.env.OMC_STATE_DIR;

  beforeEach(() => {
    cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-acp-claim-')));
    // Its own state root: a directory outside git shares the one of the home with the other ACP test files.
    process.env.OMC_STATE_DIR = join(cwd, 'state-root');
    mkdirSync(getOmcRoot(cwd), { recursive: true });
    dir = join(getOmcRoot(cwd), 'state', 'acp');
    claim = join(dir, `${ID}.claim`);
  });

  afterEach(() => {
    if (stateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = stateDir;
    rmSync(cwd, { recursive: true, force: true });
  });

  /** Plants a claim as an earlier turn left it. */
  function plant(content: string): void {
    mkdirSync(dir, { recursive: true });
    writeFileSync(claim, content);
  }

  /** The claim is taken: the new claim names this process, and releasing it leaves nothing behind. */
  function expectTaken(): void {
    const release = claimSessionTurn(cwd, ID);
    expect(JSON.parse(readFileSync(claim, 'utf8')).pid).toBe(process.pid);
    release();
    expect(readdirSync(dir)).toEqual([]);
  }

  it('holds a free session with its owner in the claim, and leaves no file behind when released', () => {
    const release = claimSessionTurn(cwd, ID);

    expect(JSON.parse(readFileSync(claim, 'utf8'))).toEqual({
      pid: process.pid,
      startedAt: getProcessStartIdentitySync(process.pid),
    });
    expect(readdirSync(dir)).toEqual([`${ID}.claim`]);
    release();
    expect(readdirSync(dir)).toEqual([]);
  });

  it('refuses a second claim while the first is held, and leaves only the first claim behind', () => {
    const release = claimSessionTurn(cwd, ID);
    try {
      expect(() => claimSessionTurn(cwd, ID)).toThrow('ACP_SESSION_BUSY');
      expect(readdirSync(dir)).toEqual([`${ID}.claim`]);
    } finally {
      release();
    }
  });

  it('refuses a claim whose live owner has this process start identity', () => {
    plant(JSON.stringify({ pid: process.pid, startedAt: getProcessStartIdentitySync(process.pid) }));

    expect(() => claimSessionTurn(cwd, ID)).toThrow('ACP_SESSION_BUSY');
  });

  it('refuses a bare pid of a live process, the claim format before start identities', () => {
    plant(String(process.pid));

    expect(() => claimSessionTurn(cwd, ID)).toThrow('ACP_SESSION_BUSY');
  });

  it('refuses a claim that cannot be read as a claim', () => {
    plant('not a claim');

    expect(() => claimSessionTurn(cwd, ID)).toThrow('ACP_SESSION_BUSY');
  });

  it('takes over a claim whose pid is dead, in the JSON format', async () => {
    plant(JSON.stringify({ pid: await deadPid(), startedAt: 'start of a process that has exited' }));

    expectTaken();
  });

  it('takes over a bare pid that is dead, the claim format before start identities', async () => {
    plant(String(await deadPid()));

    expectTaken();
  });

  it('takes over an empty claim, whose writer died before it held the claim', () => {
    plant('');
    // The pause before an empty claim is taken over is a blocking Atomics.wait: stub it so the test does not sleep.
    const pause = vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out');
    try {
      expectTaken();
      expect(pause).toHaveBeenCalledTimes(1);
    } finally {
      pause.mockRestore();
    }
  });

  it('takes over a claim whose pid now runs another process (another start identity)', () => {
    plant(JSON.stringify({ pid: process.pid, startedAt: 'start of another process' }));

    expectTaken();
  });
});
