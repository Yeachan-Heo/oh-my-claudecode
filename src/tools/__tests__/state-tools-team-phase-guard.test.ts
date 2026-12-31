import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { stateWriteTool } from '../state-tools.js';
import { resolveSessionStatePaths } from '../../lib/worktree-paths.js';

// The temporary directory is outside the trusted worktree root, so trust it as the workingDirectory, as src/__tests__/ralph-state-merge.test.ts does.
vi.mock('../../lib/worktree-paths.js', async () => {
  const actual = await vi.importActual<typeof import('../../lib/worktree-paths.js')>('../../lib/worktree-paths.js');
  return {
    ...actual,
    resolveStateWorkingDirectory: (workingDirectory?: string) => workingDirectory || process.cwd(),
  };
});

const SESSION_ID = 'phase-guard-session-01';
const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'OMC_STATE_DIR',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_TASK_LIST_ID',
  'OMC_TEAM_PHASE_GUARD',
] as const;

let TEST_DIR: string;
let configDir: string;
let statePath: string;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  TEST_DIR = mkdtempSync(join(tmpdir(), 'team-phase-guard-'));
  configDir = join(TEST_DIR, 'claude-config');
  process.env.HOME = TEST_DIR;
  process.env.USERPROFILE = TEST_DIR;
  process.env.OMC_STATE_DIR = join(TEST_DIR, 'omc-state');
  process.env.CLAUDE_CONFIG_DIR = configDir;
  delete process.env.CLAUDE_CODE_TASK_LIST_ID;
  delete process.env.OMC_TEAM_PHASE_GUARD;
  statePath = resolveSessionStatePaths('team', SESSION_ID, TEST_DIR).sessionScoped;
});

afterEach(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function writeTask(dirName: string, task: Record<string, unknown>): void {
  const dir = join(configDir, 'tasks', dirName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '3.json'), JSON.stringify(task));
}

const inProgressTask = { id: '3', subject: 'Port the parser', status: 'in_progress', owner: 'worker-1' };

function writePhase(phase: string, state?: Record<string, unknown>) {
  return stateWriteTool.handler({
    mode: 'team',
    active: true,
    current_phase: phase,
    state,
    session_id: SESSION_ID,
    workingDirectory: TEST_DIR,
  });
}

function readState(): Record<string, unknown> {
  return JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
}

async function enterFixLoops(entries: number): Promise<void> {
  expect((await writePhase('team-exec')).isError).not.toBe(true);
  for (let entry = 0; entry < entries; entry++) {
    expect((await writePhase('team-verify')).isError).not.toBe(true);
    expect((await writePhase('team-fix')).isError).not.toBe(true);
  }
}

describe('state_write team phase guard', () => {
  it('writes team-verify with the guard off while a task is in progress', async () => {
    writeTask(`session-${SESSION_ID.slice(0, 8)}`, inProgressTask);

    expect((await writePhase('team-exec')).isError).not.toBe(true);
    const result = await writePhase('team-verify');

    expect(result.isError).not.toBe(true);
    expect(readState().current_phase).toBe('team-verify');
  });

  it.each([
    ['session-<first 8 characters>', `session-${SESSION_ID.slice(0, 8)}`],
    ['full session id', SESSION_ID],
  ])('refuses team-verify with the guard on while a task is in progress in the %s task directory', async (_label, dirName) => {
    process.env.OMC_TEAM_PHASE_GUARD = '1';
    writeTask(dirName, inProgressTask);

    expect((await writePhase('team-exec')).isError).not.toBe(true);
    const result = await writePhase('team-verify');

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('team-verify refused');
    expect(result.content[0].text).toContain('#3');
    expect(readState().current_phase).toBe('team-exec');
  });

  it('fails the fix loop on the fourth entry into team-fix with OMC_TEAM_PHASE_GUARD=1', async () => {
    process.env.OMC_TEAM_PHASE_GUARD = '1';

    expect((await writePhase('team-exec')).isError).not.toBe(true);
    const counters: unknown[] = [];
    for (let entry = 0; entry < 3; entry++) {
      expect((await writePhase('team-verify')).isError).not.toBe(true);
      const result = await writePhase('team-fix');
      expect(result.isError).not.toBe(true);
      counters.push(readState().fix_loop_count);
    }
    expect(counters).toEqual([1, 2, 3]);

    expect((await writePhase('team-verify')).isError).not.toBe(true);
    const fourth = await writePhase('team-fix');

    expect(fourth.isError).not.toBe(true);
    const state = readState();
    expect(state.current_phase).toBe('failed');
    expect(state.active).toBe(false);
    expect(state.fix_loop_count).toBe(4);
    expect(state.last_failure_reason).toBe('fix-loop-max-attempts-exceeded');
  });

  it('leaves the fourth team-fix entry in team-fix without a limit when OMC_TEAM_PHASE_GUARD is unset', async () => {
    await enterFixLoops(4);

    expect(readState().current_phase).toBe('team-fix');
    expect(readState().fix_loop_count).toBeUndefined();
  });

  it('keeps max_fix_loops as written and adds no notice when OMC_TEAM_PHASE_GUARD is unset', async () => {
    expect((await writePhase('team-exec')).isError).not.toBe(true);

    const result = await writePhase('team-fix', { max_fix_loops: 10 });

    expect(result.isError).not.toBe(true);
    expect(result.content[0].text).not.toContain('NOTICE');
    expect(readState().max_fix_loops).toBe(10);
    expect(readState().fix_loop_count).toBeUndefined();
  });

  it('leaves the fourth team-fix entry in team-fix when OMC_TEAM_PHASE_GUARD is 0', async () => {
    process.env.OMC_TEAM_PHASE_GUARD = '0';

    await enterFixLoops(4);

    expect(readState().current_phase).toBe('team-fix');
    expect(readState().fix_loop_count).toBeUndefined();
  });

  it('keeps the limit at 3 and reports a notice when a write raises max_fix_loops without a reason', async () => {
    process.env.OMC_TEAM_PHASE_GUARD = '1';
    expect((await writePhase('team-exec')).isError).not.toBe(true);

    const result = await writePhase('team-fix', { max_fix_loops: 10 });

    expect(result.isError).not.toBe(true);
    expect(result.content[0].text).toContain('NOTICE: max_fix_loops was kept at 3.');
    expect(readState().max_fix_loops).toBeUndefined();
    expect(readState().fix_loop_count).toBe(1);
  });

  it('writes a limit equal to the stored one without a notice', async () => {
    process.env.OMC_TEAM_PHASE_GUARD = '1';
    expect((await writePhase('team-exec', { max_fix_loops: 3 })).isError).not.toBe(true);

    const result = await writePhase('team-fix', { max_fix_loops: '3' });

    expect(result.isError).not.toBe(true);
    expect(result.content[0].text).not.toContain('NOTICE');
  });

  it('starts a new run at zero fix loops when the stored run is inactive', async () => {
    process.env.OMC_TEAM_PHASE_GUARD = '1';
    expect((await stateWriteTool.handler({
      mode: 'team',
      active: false,
      current_phase: 'team-exec',
      state: { fix_loop_count: 3 },
      session_id: SESSION_ID,
      workingDirectory: TEST_DIR,
    })).isError).not.toBe(true);

    expect((await writePhase('team-plan')).isError).not.toBe(true);
    expect(readState().fix_loop_count).toBe(0);

    expect((await writePhase('team-fix')).isError).not.toBe(true);
    expect(readState().fix_loop_count).toBe(1);
  });

  it('enters team-fix past the default limit with a raised limit and a reason from the user or lead', async () => {
    process.env.OMC_TEAM_PHASE_GUARD = '1';
    await enterFixLoops(4);
    expect(readState().current_phase).toBe('failed');

    const result = await writePhase('team-fix', {
      max_fix_loops: 5,
      fix_loop_override_reason: 'the user approved a fifth loop',
    });

    expect(result.isError).not.toBe(true);
    const state = readState();
    expect(state.current_phase).toBe('team-fix');
    expect(state.fix_loop_count).toBe(5);
  });
});
