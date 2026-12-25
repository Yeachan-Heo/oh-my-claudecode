/**
 * state_write of the ralph and ralplan modes (src/tools/state-tools.ts, the generic branch).
 * A later write of the same session keeps the fields of its active run; a finished run is not merged into.
 * The state files are written under a temporary directory only.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stateWriteTool } from '../tools/state-tools.js';

// Trust the temporary directory as the workingDirectory root, as src/tools/__tests__/state-tools.test.ts does.
vi.mock('../lib/worktree-paths.js', async () => {
  const actual = await vi.importActual<typeof import('../lib/worktree-paths.js')>('../lib/worktree-paths.js');
  return {
    ...actual,
    getOmcRoot: vi.fn((workingDirectory?: string) => process.env.OMC_STATE_DIR
      ? actual.getOmcRoot(workingDirectory)
      : join(workingDirectory || process.cwd(), '.omc')),
    validateWorkingDirectory: vi.fn((workingDirectory?: string) => workingDirectory || process.cwd()),
    resolveNonGitStateAnchor: vi.fn((workingDirectory?: string) => workingDirectory || process.cwd()),
    resolveStateWorkingDirectory: vi.fn((workingDirectory?: string) => workingDirectory || process.cwd()),
  };
});

const STARTED = '2026-12-25T10:00:00.000Z';
const FINISHED = '2026-12-25T11:00:00.000Z';
const SESSION = 'sess-ralph-1';

let dir: string;

function statePath(mode: string, sessionId?: string): string {
  return sessionId
    ? join(dir, '.omc', 'state', 'sessions', sessionId, `${mode}-state.json`)
    : join(dir, '.omc', 'state', `${mode}-state.json`);
}

function readState(mode: string, sessionId?: string): Record<string, unknown> {
  expect(existsSync(statePath(mode, sessionId)), `missing ${statePath(mode, sessionId)}`).toBe(true);
  return JSON.parse(readFileSync(statePath(mode, sessionId), 'utf-8')) as Record<string, unknown>;
}

describe('state_write keeps the run fields of the same session', () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-ralph-state-merge-'));
    // Make the temporary directory a git repository, so the state path resolved inside worktree-paths lands under dir.
    execFileSync('git', ['init', '-q'], { cwd: dir });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('[D066-N1] a write of the same session that omits started_at and session_id keeps both of them', async () => {
    const first = await stateWriteTool.handler({
      mode: 'ralph',
      active: true,
      iteration: 1,
      started_at: STARTED,
      session_id: SESSION,
      workingDirectory: dir,
    });
    expect(first.isError).toBeUndefined();

    const second = await stateWriteTool.handler({
      mode: 'ralph',
      iteration: 2,
      session_id: SESSION,
      workingDirectory: dir,
    });
    expect(second.isError).toBeUndefined();

    expect(readState('ralph', SESSION)).toMatchObject({
      active: true,
      iteration: 2,
      started_at: STARTED,
      session_id: SESSION,
    });
  });

  it('[D01819] a write that omits the prompt and the limit keeps them and the active flag', async () => {
    const first = await stateWriteTool.handler({
      mode: 'ralph',
      active: true,
      iteration: 1,
      max_iterations: 10,
      task_description: 'napraw parser',
      started_at: STARTED,
      workingDirectory: dir,
    });
    expect(first.isError).toBeUndefined();

    const second = await stateWriteTool.handler({
      mode: 'ralph',
      iteration: 2,
      workingDirectory: dir,
    });
    expect(second.isError).toBeUndefined();

    expect(readState('ralph')).toMatchObject({
      active: true,
      iteration: 2,
      max_iterations: 10,
      task_description: 'napraw parser',
    });
  });

  it('[D066-N1] an active write without started_at and session_id records both', async () => {
    const started = await stateWriteTool.handler({
      mode: 'ralph',
      active: true,
      iteration: 1,
      session_id: SESSION,
      workingDirectory: dir,
    });
    expect(started.isError).toBeUndefined();

    const state = readState('ralph', SESSION);
    expect(state.session_id).toBe(SESSION);
    expect(typeof state.started_at).toBe('string');
    expect(Number.isNaN(Date.parse(state.started_at as string))).toBe(false);
  });

  it('an active write without session_id records the start time and no owner', async () => {
    const started = await stateWriteTool.handler({
      mode: 'ralph',
      active: true,
      iteration: 1,
      workingDirectory: dir,
    });
    expect(started.isError).toBeUndefined();

    const state = readState('ralph');
    expect(typeof state.started_at).toBe('string');
    expect(state).not.toHaveProperty('session_id');
  });

  // The run's owner is set through `state`, so the run lives in the legacy file that a write without session_id reaches.
  it('a ralph write without session_id continues an owned run as an update', async () => {
    const owned = await stateWriteTool.handler({
      mode: 'ralph',
      active: true,
      iteration: 1,
      task_description: 'zadanie innej sesji',
      state: { session_id: SESSION },
      workingDirectory: dir,
    });
    expect(owned.isError).toBeUndefined();

    const anonymous = await stateWriteTool.handler({
      mode: 'ralph',
      iteration: 2,
      workingDirectory: dir,
    });
    expect(anonymous.isError).toBeUndefined();

    const state = readState('ralph');
    expect(state).toMatchObject({ iteration: 2, task_description: 'zadanie innej sesji', session_id: SESSION });
  });

  it('a ralph write without session_id that starts a second run takes no field of the first one', async () => {
    const first = await stateWriteTool.handler({
      mode: 'ralph',
      active: true,
      iteration: 1,
      max_iterations: 10,
      task_description: 'zadanie A',
      started_at: STARTED,
      state: { session_id: SESSION },
      workingDirectory: dir,
    });
    expect(first.isError).toBeUndefined();

    const second = await stateWriteTool.handler({
      mode: 'ralph',
      active: true,
      iteration: 1,
      task_description: 'zadanie B',
      workingDirectory: dir,
    });
    expect(second.isError).toBeUndefined();

    const state = readState('ralph');
    expect(state).toMatchObject({ active: true, iteration: 1, task_description: 'zadanie B' });
    expect(state).not.toHaveProperty('session_id');
    expect(state).not.toHaveProperty('max_iterations');
    expect(state.started_at).not.toBe(STARTED);
    expect(Number.isNaN(Date.parse(state.started_at as string))).toBe(false);
  });

  it('a ralph write without session_id that starts a run at iteration 1 without a prompt takes no owner of an owned run with a prompt', async () => {
    const owned = await stateWriteTool.handler({
      mode: 'ralph',
      active: true,
      iteration: 1,
      task_description: 'stary',
      started_at: STARTED,
      state: { session_id: SESSION },
      workingDirectory: dir,
    });
    expect(owned.isError).toBeUndefined();

    const anonymous = await stateWriteTool.handler({
      mode: 'ralph',
      active: true,
      iteration: 1,
      workingDirectory: dir,
    });
    expect(anonymous.isError).toBeUndefined();

    const state = readState('ralph');
    expect(state).not.toHaveProperty('session_id');
    expect(state).not.toHaveProperty('task_description');
    expect(state.started_at).not.toBe(STARTED);
  });

  it('a ralph write without session_id that starts a run at iteration 1 with a prompt takes no owner of an owned run without one', async () => {
    const owned = await stateWriteTool.handler({
      mode: 'ralph',
      active: true,
      iteration: 1,
      started_at: STARTED,
      state: { session_id: SESSION },
      workingDirectory: dir,
    });
    expect(owned.isError).toBeUndefined();

    const anonymous = await stateWriteTool.handler({
      mode: 'ralph',
      active: true,
      iteration: 1,
      task_description: 'nowy',
      workingDirectory: dir,
    });
    expect(anonymous.isError).toBeUndefined();

    const state = readState('ralph');
    expect(state).toMatchObject({ task_description: 'nowy' });
    expect(state).not.toHaveProperty('session_id');
    expect(state.started_at).not.toBe(STARTED);
  });

  it('an active ralph write without session_id at a later iteration keeps the run fields it does not name', async () => {
    const started = await stateWriteTool.handler({
      mode: 'ralph',
      active: true,
      iteration: 5,
      max_iterations: 10,
      task_description: 'zadanie A',
      started_at: STARTED,
      state: { session_id: SESSION, prompt: 'zadanie A', linked_ultrawork: true },
      workingDirectory: dir,
    });
    expect(started.isError).toBeUndefined();

    const progress = await stateWriteTool.handler({ mode: 'ralph', active: true, iteration: 6, workingDirectory: dir });
    expect(progress.isError).toBeUndefined();

    expect(readState('ralph')).toMatchObject({
      active: true, iteration: 6, max_iterations: 10, task_description: 'zadanie A', prompt: 'zadanie A',
      linked_ultrawork: true, started_at: STARTED, session_id: SESSION,
    });
  });

  it('a ralph write without session_id that repeats the prompt at iteration 1 continues the run', async () => {
    const started = await stateWriteTool.handler({
      mode: 'ralph',
      active: true,
      iteration: 1,
      task_description: 'zadanie A',
      started_at: STARTED,
      state: { session_id: SESSION },
      workingDirectory: dir,
    });
    expect(started.isError).toBeUndefined();

    const repeated = await stateWriteTool.handler({
      mode: 'ralph',
      active: true,
      iteration: 1,
      task_description: 'zadanie A',
      workingDirectory: dir,
    });
    expect(repeated.isError).toBeUndefined();

    expect(readState('ralph')).toMatchObject({ started_at: STARTED, session_id: SESSION, task_description: 'zadanie A' });
  });

  it('a ralph write that restarts at iteration 1 starts from zero, and a later iteration of the same run is an update', async () => {
    const first = await stateWriteTool.handler({
      mode: 'ralph',
      active: true,
      iteration: 3,
      max_iterations: 10,
      task_description: 'zadanie A',
      started_at: STARTED,
      state: { session_id: SESSION },
      workingDirectory: dir,
    });
    expect(first.isError).toBeUndefined();

    const update = await stateWriteTool.handler({
      mode: 'ralph',
      iteration: 4,
      workingDirectory: dir,
    });
    expect(update.isError).toBeUndefined();
    expect(readState('ralph')).toMatchObject({ iteration: 4, started_at: STARTED, session_id: SESSION, max_iterations: 10 });

    const restart = await stateWriteTool.handler({
      mode: 'ralph',
      active: true,
      iteration: 1,
      task_description: 'zadanie A',
      workingDirectory: dir,
    });
    expect(restart.isError).toBeUndefined();
    const state = readState('ralph');
    expect(state).toMatchObject({ active: true, iteration: 1, task_description: 'zadanie A' });
    expect(state).not.toHaveProperty('session_id');
    expect(state).not.toHaveProperty('max_iterations');
    expect(state.started_at).not.toBe(STARTED);
  });

  it('a ralplan run started after a finished one starts from zero', async () => {
    const started = await stateWriteTool.handler({
      mode: 'ralplan',
      active: true,
      current_phase: 'plan',
      task_description: 'plan A',
      started_at: STARTED,
      session_id: SESSION,
      workingDirectory: dir,
    });
    expect(started.isError).toBeUndefined();

    const finished = await stateWriteTool.handler({
      mode: 'ralplan',
      active: false,
      current_phase: 'complete',
      completed_at: FINISHED,
      session_id: SESSION,
      workingDirectory: dir,
    });
    expect(finished.isError).toBeUndefined();
    expect(readState('ralplan', SESSION)).toMatchObject({ active: false, task_description: 'plan A' });

    const next = await stateWriteTool.handler({
      mode: 'ralplan',
      active: true,
      current_phase: 'plan',
      session_id: SESSION,
      workingDirectory: dir,
    });
    expect(next.isError).toBeUndefined();

    const state = readState('ralplan', SESSION);
    expect(state).toMatchObject({ active: true, current_phase: 'plan' });
    expect(state).not.toHaveProperty('completed_at');
    expect(state).not.toHaveProperty('task_description');
  });

  describe('a write that does not start a new ralph run keeps the active run (review of a5263e53d5)', () => {
    const write = (args: Record<string, unknown>) => stateWriteTool.handler({
      mode: 'ralph',
      workingDirectory: dir,
      ...args,
    } as Parameters<typeof stateWriteTool.handler>[0]);

    it('a partial write without active keeps the run fields, anonymous', async () => {
      expect((await write({ active: true, iteration: 5, max_iterations: 20, task_description: 't1', started_at: STARTED, state: { session_id: SESSION, linked_ultrawork: 'uw-1' } })).isError).toBeUndefined();
      expect((await write({ task_description: 't1 refined' })).isError).toBeUndefined();
      expect(readState('ralph')).toMatchObject({
        active: true,
        iteration: 5,
        max_iterations: 20,
        task_description: 't1 refined',
        started_at: STARTED,
        session_id: SESSION,
        linked_ultrawork: 'uw-1',
      });
    });

    it('a partial write of the owner session without active keeps the run fields', async () => {
      await write({ active: true, iteration: 5, max_iterations: 20, task_description: 't1', started_at: STARTED, session_id: SESSION, state: { linked_ultrawork: 'uw-1' } });
      await write({ task_description: 't1 refined', session_id: SESSION });
      expect(readState('ralph', SESSION)).toMatchObject({
        active: true,
        iteration: 5,
        max_iterations: 20,
        task_description: 't1 refined',
        started_at: STARTED,
        linked_ultrawork: 'uw-1',
      });
    });

    it('a partial write with iteration 6 and a task keeps the run', async () => {
      await write({ active: true, iteration: 5, max_iterations: 20, task_description: 't1', started_at: STARTED, state: { session_id: SESSION } });
      await write({ iteration: 6, task_description: 't1' });
      expect(readState('ralph')).toMatchObject({ active: true, iteration: 6, max_iterations: 20, started_at: STARTED, session_id: SESSION });
    });

    it('a partial write at iteration 1 without active keeps the run and does not restart it', async () => {
      await write({ active: true, iteration: 5, max_iterations: 20, task_description: 't1', started_at: STARTED, state: { session_id: SESSION } });
      await write({ iteration: 1 });
      expect(readState('ralph')).toMatchObject({
        active: true,
        iteration: 1,
        max_iterations: 20,
        task_description: 't1',
        started_at: STARTED,
        session_id: SESSION,
      });
    });

    it('an owner refining its task with active:true at a later iteration keeps the run fields', async () => {
      await write({ active: true, iteration: 5, max_iterations: 20, task_description: 't1', started_at: STARTED, session_id: SESSION, state: { linked_ultrawork: 'uw-1' } });
      await write({ active: true, iteration: 5, task_description: 't1 refined', session_id: SESSION });
      expect(readState('ralph', SESSION)).toMatchObject({
        active: true,
        iteration: 5,
        max_iterations: 20,
        task_description: 't1 refined',
        started_at: STARTED,
        linked_ultrawork: 'uw-1',
      });
    });

    it('an owner restarting at iteration 1 with active:true starts from zero', async () => {
      await write({ active: true, iteration: 3, max_iterations: 20, task_description: 't1', started_at: STARTED, session_id: SESSION });
      await write({ active: true, iteration: 1, task_description: 't1', session_id: SESSION });
      const state = readState('ralph', SESSION);
      expect(state).toMatchObject({ active: true, iteration: 1, session_id: SESSION });
      expect(state).not.toHaveProperty('max_iterations');
      expect(state.started_at).not.toBe(STARTED);
    });

    it('an anonymous start at iteration 1 with another prompt starts a new run and takes no owner', async () => {
      await write({ active: true, iteration: 1, started_at: STARTED, state: { session_id: SESSION, prompt: 'old' } });
      await write({ active: true, iteration: 1, state: { prompt: 'new' } });
      const state = readState('ralph');
      expect(state).toMatchObject({ active: true, iteration: 1, prompt: 'new' });
      expect(state).not.toHaveProperty('session_id');
      expect(state.started_at).not.toBe(STARTED);
    });

    it('an anonymous active write with another prompt, naming no iteration, starts a new run', async () => {
      await write({ active: true, iteration: 5, max_iterations: 20, started_at: STARTED, state: { session_id: SESSION, prompt: 'old' } });
      await write({ active: true, state: { prompt: 'new' } });
      const state = readState('ralph');
      expect(state).toMatchObject({ prompt: 'new' });
      expect(state).not.toHaveProperty('session_id');
      expect(state).not.toHaveProperty('max_iterations');
    });

    it('an owner writing another prompt without an iteration keeps the run', async () => {
      await write({ active: true, iteration: 5, max_iterations: 20, started_at: STARTED, session_id: SESSION, state: { prompt: 'old' } });
      await write({ active: true, session_id: SESSION, state: { prompt: 'new' } });
      expect(readState('ralph', SESSION)).toMatchObject({
        active: true,
        iteration: 5,
        max_iterations: 20,
        prompt: 'new',
        started_at: STARTED,
      });
    });
  });
});
