/**
 * Repro for state_write of the ralph mode (src/tools/state-tools.ts, the generic branch).
 * A later write that does not name a field must keep it: started_at, session_id, task_description, max_iterations.
 * The state file is written under a temporary directory only.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stateWriteTool } from '../../tools/state-tools.js';

const STARTED = '2026-12-25T10:00:00.000Z';

let dir: string;

function statePath(): string {
  return join(dir, '.omc', 'state', 'ralph-state.json');
}

function readState(): Record<string, unknown> {
  expect(existsSync(statePath()), `missing ${statePath()}`).toBe(true);
  return JSON.parse(readFileSync(statePath(), 'utf-8')) as Record<string, unknown>;
}

describe('s5974-n2 state_write keeps the ralph run fields', () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 's5974-ralph-state-'));
    // The state tools validate the working directory against the git repository of the process cwd.
    spawnSync('git', ['init', '-q', dir], { stdio: 'pipe' });
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('[D066-N1] a write that omits started_at and session_id keeps both of them', async () => {
    const first = await stateWriteTool.handler({
      mode: 'ralph',
      active: true,
      iteration: 1,
      started_at: STARTED,
      state: { session_id: 'sess-ralph-1' },
      workingDirectory: dir,
    });
    expect(first.isError).toBeUndefined();

    const second = await stateWriteTool.handler({
      mode: 'ralph',
      iteration: 2,
      workingDirectory: dir,
    });
    expect(second.isError).toBeUndefined();

    expect(readState()).toMatchObject({
      active: true,
      iteration: 2,
      started_at: STARTED,
      session_id: 'sess-ralph-1',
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

    expect(readState()).toMatchObject({
      active: true,
      iteration: 2,
      max_iterations: 10,
      task_description: 'napraw parser',
    });
  });
});
