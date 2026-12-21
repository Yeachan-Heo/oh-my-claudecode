/* global process */
/**
 * Background jobs of a subagent (OMC_BG_JOBS_GATE=1), end to end through the hooks as Claude Code runs them: the PreToolUse hook
 * (scripts/pre-tool-enforcer.mjs) records a run_in_background call of the agent, the SubagentStart and SubagentStop hooks
 * (scripts/subagent-tracker.mjs) run around it, and the stop is held while the host still lists the job as running.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readOwnedJobs, recordOwnedJob } from '../../scripts/lib/owned-jobs.mjs';

const REPO = resolve(process.cwd());
const SESSION = 'sess-owned-jobs-hooks';
const AGENT_TYPE = 'oh-my-claudecode:executor';
const REPORT = 'Executor report: the change is in place and the focused tests pass.';

describe('owned background jobs through the hooks (OMC_BG_JOBS_GATE=1, OMC_SUBAGENT_STOP_GATE=1)', () => {
  let home;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'owned-jobs-hooks-'));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  const run = (script, args, payload) =>
      execFileSync(process.execPath, [join(REPO, 'scripts', script), ...args], {
        cwd: REPO,
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          CLAUDE_PLUGIN_ROOT: REPO,
          DISABLE_OMC: '',
          OMC_SKIP_HOOKS: '',
          OMC_JEV_POOL: '',
          OMC_AGENT_YIELD: '',
          OMC_BG_JOBS_GATE: '1',
          OMC_SUBAGENT_STOP_GATE: '1',
        },
        input: JSON.stringify(payload),
        encoding: 'utf8',
      }).trim();

  const base = (agentId, cwd = home) => ({
    session_id: SESSION,
    cwd,
    transcript_path: join(home, 'transcript.jsonl'),
    permission_mode: 'default',
    agent_id: agentId,
    agent_type: AGENT_TYPE,
  });

  const omcRoot = () => join(home, '.omc');

  const callBash = (agentId, toolInput, cwd = home) =>
    run('pre-tool-enforcer.mjs', [], {
      ...base(agentId, cwd),
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_use_id: 'tu-bash-1',
      tool_input: toolInput,
    });

  const start = (agentId, cwd = home) => run('subagent-tracker.mjs', ['start'], { ...base(agentId, cwd), hook_event_name: 'SubagentStart', prompt: 'do the task' });

  const stop = (agentId, background_tasks, cwd = home) =>
    JSON.parse(
      run('subagent-tracker.mjs', ['stop'], {
        ...base(agentId, cwd),
        hook_event_name: 'SubagentStop',
        last_assistant_message: REPORT,
        background_tasks,
      }),
    );

  it('records the background Bash call of the agent, then holds its stop while the host lists the job as running', { timeout: 120_000 }, () => {
    callBash('ag-owned-1', { command: 'npm test', run_in_background: true });
    expect(readOwnedJobs(omcRoot(), SESSION, 'ag-owned-1')).toEqual([
      expect.objectContaining({ id: 'tu-bash-1', type: 'shell', description: 'npm test' }),
    ]);

    start('ag-owned-1');
    const output = stop('ag-owned-1', [{ id: 'b1', type: 'shell', status: 'running', command: 'npm test' }]);

    expect(output.decision).toBe('block');
    expect(output.reason).toContain('b1');
  }, 120_000);

  it('does not record a foreground Bash call, so the stop of that agent is not held for it', { timeout: 120_000 }, () => {
    callBash('ag-owned-2', { command: 'npm test', run_in_background: false });
    expect(readOwnedJobs(omcRoot(), SESSION, 'ag-owned-2')).toEqual([]);

    start('ag-owned-2');
    const output = stop('ag-owned-2', [{ id: 'b2', type: 'shell', status: 'running', command: 'npm test' }]);

    expect(output.decision).toBeUndefined();
  }, 120_000);

  it('does not hold the stop of an agent that started no job, even when the host lists one', { timeout: 120_000 }, () => {
    start('ag-owned-3');
    const output = stop('ag-owned-3', [{ id: 'b3', type: 'shell', status: 'running', command: 'npm test' }]);

    expect(output.decision).toBeUndefined();
  }, 120_000);

  it('holds the stop for a job recorded under the legacy git-subdirectory root', { timeout: 120_000 }, () => {
    const repo = join(home, 'repo');
    const subdir = join(repo, 'packages', 'app');
    mkdirSync(subdir, { recursive: true });
    execFileSync('git', ['init', '--quiet'], { cwd: repo, stdio: 'pipe' });
    recordOwnedJob(join(subdir, '.omc'), SESSION, 'ag-owned-4', {
      id: 'b4',
      type: 'shell',
      description: 'npm test',
    });

    start('ag-owned-4', subdir);
    const output = stop('ag-owned-4', [
      { id: 'b4', type: 'shell', status: 'running', command: 'npm test' },
    ], subdir);

    expect(output.decision).toBe('block');
    expect(output.reason).toContain('b4');
  }, 120_000);
});
