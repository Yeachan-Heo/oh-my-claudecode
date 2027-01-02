import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  statSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  checkpointIdForTurn,
  createCheckpoint,
  diffCheckpoint,
  isWorktreeDirty,
  listCheckpoints,
  pruneCheckpoints,
  recordTurnPoint,
  recordWorkPoint,
  rollbackToCheckpoint,
  type CheckpointEntry,
} from '../../src/features/checkpoint/index.js';
import { getGlobalOmcStateRoot } from '../../src/utils/paths.js';
import {
  AUTO_CHECKPOINT_FILTER_NOTICE,
  AUTO_CHECKPOINT_TIMEOUT_NOTICE,
  onPreTool,
  onTurn,
  saveWork,
  WORK_POINT_FAILED_BRIEF_NOTICE,
  WORK_POINT_FAILED_NOTICE,
} from '../../scripts/lib/auto-checkpoint.mjs';
import { autoCheckpointsOn } from '../../scripts/lib/auto-checkpoint-switch.mjs';
import { bashOnlyReads } from '../../scripts/lib/effect-guard.mjs';
import { resolveSessionStatePathsForHook } from '../../scripts/lib/state-root.mjs';

const root = process.cwd();
const KEYWORD_DETECTOR = join(root, 'scripts', 'keyword-detector.mjs');
const PRE_TOOL_ENFORCER = join(root, 'scripts', 'pre-tool-enforcer.mjs');
const GIT_GUARDRAILS = join(root, 'scripts', 'git-guardrails.mjs');
const SWITCHES = [
  'OMC_AUTO_CHECKPOINT',
  'OMC_AUTO_CHECKPOINT_KEEP',
  'OMC_AUTO_CHECKPOINT_DAYS',
  'OMC_AUTO_COMMIT',
  'OMC_AUTO_COMMIT_DIRTY',
  'OMC_PRESERVE_DIRTY',
  'OMC_CHECKPOINT_WARMUP',
  // The hooks look for a run in this project too, and the session that runs the tests can have one.
  'CLAUDE_PROJECT_DIR',
];

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

/** A repository with one commit; `.omc/` is the hook state directory, so it is ignored by the snapshot. */
function gitRepo(): string {
  const dir = tempDir('omc-auto-cp-');
  git(dir, ['init', '-q']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(dir, 'a.txt'), 'a\n');
  git(dir, ['add', 'a.txt']);
  git(dir, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init']);
  return dir;
}

interface HookResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Sandbox env: HOME and OMC_HOME point at a temp home, so no real ~/.omc is touched. */
function hookEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OMC_HOME: join(home, 'omc-home'), ...extra };
  for (const name of SWITCHES) if (!(name in extra)) delete env[name];
  delete env.DISABLE_OMC;
  delete env.OMC_TEAM_WORKER;
  delete env.OMX_TEAM_WORKER;
  return env;
}

function runHook(script: string, payload: Record<string, unknown>, cwd: string, env: NodeJS.ProcessEnv): Promise<HookResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [script], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(payload));
  });
}

/** One user turn: the prompt, then the tool calls of the turn. */
async function userTurn(cwd: string, home: string, env: NodeJS.ProcessEnv, prompt: string, tools: Array<Record<string, unknown>>): Promise<void> {
  const result = await runHook(KEYWORD_DETECTOR, { session_id: 's1', prompt, cwd }, cwd, hookEnv(home, env));
  expect(result.code).toBe(0);
  for (const tool of tools) {
    const hook = await runHook(PRE_TOOL_ENFORCER, { session_id: 's1', cwd, ...tool }, cwd, hookEnv(home, env));
    expect(hook.code).toBe(0);
  }
}

const WRITE_A = { tool_name: 'Write', tool_input: { file_path: 'a.txt' } };
const BASH_AG1 = { tool_name: 'Bash', agent_id: 'ag1', tool_input: { command: 'ls' } };
const WRITE_AG1 = { tool_name: 'Write', agent_id: 'ag1', tool_input: { file_path: 'a.txt' } };

describe('auto checkpoints from the keyword and pre-tool hooks', () => {
  it('writes one checkpoint per turn and none for a later agent whose tree is unchanged, and moves no HEAD', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');
    const headBefore = git(dir, ['rev-parse', 'HEAD']);

    await userTurn(dir, home, { OMC_AUTO_CHECKPOINT: '1' }, 'fix bug', [WRITE_A, WRITE_A, BASH_AG1]);

    const labels = listCheckpoints(dir).map((entry) => entry.label).sort();
    expect(labels).toEqual(['auto t1 s1/main: fix bug']);
    expect(git(dir, ['rev-parse', 'HEAD'])).toBe(headBefore);
  });

  it('takes the turn point before research_exec, the only write of its turn', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');

    await userTurn(dir, home, { OMC_AUTO_CHECKPOINT: '1' }, 'run the analysis', [{ tool_name: 'mcp__t__research_exec', tool_input: { code: 'x = 1' } }]);

    expect(listCheckpoints(dir).map((entry) => entry.label)).toEqual(['auto t1 s1/main: run the analysis']);
  });

  it('gives a later agent its own point when the tree changed after the main agent wrote', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');
    const env = { OMC_AUTO_CHECKPOINT: '1' };
    await runHook(KEYWORD_DETECTOR, { session_id: 's1', prompt: 'fix bug', cwd: dir }, dir, hookEnv(home, env));
    const main = await runHook(PRE_TOOL_ENFORCER, { session_id: 's1', cwd: dir, ...WRITE_A }, dir, hookEnv(home, env));
    expect(main.code).toBe(0);
    writeFileSync(join(dir, 'a.txt'), 'agent edit\n');
    const ag1 = await runHook(PRE_TOOL_ENFORCER, { session_id: 's1', cwd: dir, ...WRITE_AG1 }, dir, hookEnv(home, env));
    expect(ag1.code).toBe(0);

    const labels = listCheckpoints(dir).map((entry) => entry.label).sort();
    expect(labels).toEqual(['auto t1 s1/ag1: fix bug', 'auto t1 s1/main: fix bug']);
  });

  // A turn of a long run can last for hours, so its first point does not hold the work done since.
  describe('with OMC_PRESERVE_DIRTY=1, work done later in the turn', () => {
    async function workLostTo(command: string, env: Record<string, string>): Promise<{ dir: string; saved: CheckpointEntry[] }> {
      const dir = gitRepo();
      const home = tempDir('omc-auto-home-');
      await userTurn(dir, home, env, 'fix bug', [WRITE_A]);
      writeFileSync(join(dir, 'a.txt'), 'later work\n');
      writeFileSync(join(dir, 'new.txt'), 'new work\n');
      const hook = await runHook(PRE_TOOL_ENFORCER, { session_id: 's1', cwd: dir, tool_name: 'Bash', tool_input: { command } }, dir, hookEnv(home, env));
      expect(hook.code).toBe(0);
      execFileSync('bash', ['-c', command], { cwd: dir, stdio: 'ignore' });
      expect(existsSync(join(dir, 'new.txt')) && readFileSync(join(dir, 'a.txt'), 'utf8') === 'later work\n').toBe(false);
      return { dir, saved: listCheckpoints(dir).filter((entry) => entry.label.startsWith('work ')) };
    }

    it.each([
      'git reset -q --hard',
      "T='git reset -q --hard'; trap \"$T\" EXIT",
      'echo Z2l0IHJlc2V0IC0taGFyZA== | base64 -d | sh',
      'git clean -fdq >/dev/null',
      'rm -rf a.txt new.txt',
    ])('can be restored after %s', async (command) => {
      const { dir, saved } = await workLostTo(command, { OMC_PRESERVE_DIRTY: '1' });
      expect(saved.map((entry) => entry.label)).toEqual([`work s1/main in ${basename(dir)}: before Bash`]);

      rollbackToCheckpoint(dir, saved[0].id, { force: true });

      expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('later work\n');
      expect(readFileSync(join(dir, 'new.txt'), 'utf8')).toBe('new work\n');
    });

    it('has no point without the switch', async () => {
      const { saved } = await workLostTo('git reset -q --hard', {});
      expect(saved).toEqual([]);
    });
  });

  it('with OMC_PRESERVE_DIRTY=1 adds no work point for a read or an unchanged tree, and keeps the turn point for rollback --turn', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');
    const env = { OMC_PRESERVE_DIRTY: '1' };
    const bash = (command: string) => ({ tool_name: 'Bash', tool_input: { command } });
    const workPoints = () => listCheckpoints(dir).filter((entry) => entry.label.startsWith('work '));
    await userTurn(dir, home, env, 'fix bug', [WRITE_A, bash('npm test'), bash('npm test')]);
    expect(workPoints()).toHaveLength(1);

    writeFileSync(join(dir, 'a.txt'), 'later work\n');
    const read = await runHook(PRE_TOOL_ENFORCER, { session_id: 's1', cwd: dir, ...bash('cat a.txt') }, dir, hookEnv(home, env));
    expect(read.code).toBe(0);
    expect(workPoints()).toHaveLength(1);

    const run = await runHook(PRE_TOOL_ENFORCER, { session_id: 's1', cwd: dir, ...bash('npm test') }, dir, hookEnv(home, env));
    expect(run.code).toBe(0);
    expect(workPoints()).toHaveLength(2);
    expect(git(dir, ['show', `${checkpointIdForTurn(dir, 1)}:a.txt`])).toBe(git(dir, ['show', 'HEAD:a.txt']));
  });

  describe('with OMC_PRESERVE_DIRTY=1, a program call in a session without a turn in this directory', () => {
    const labels = (dir: string) => listCheckpoints(dir).map((entry) => entry.label);
    const make = { tool_name: 'Bash', tool_input: { command: 'make' } };

    it('is recorded in a team worker, whose prompts start no turn', async () => {
      const dir = gitRepo();
      const env = { ...hookEnv(tempDir('omc-auto-home-'), { OMC_PRESERVE_DIRTY: '1' }), OMC_TEAM_WORKER: 't/worker-1' };
      await runHook(KEYWORD_DETECTOR, { session_id: 's1', prompt: 'work', cwd: dir }, dir, env);
      writeFileSync(join(dir, 'a.txt'), 'worker\n');

      await runHook(PRE_TOOL_ENFORCER, { session_id: 's1', cwd: dir, ...make }, dir, env);

      expect(labels(dir)).toEqual([`work s1/main in ${basename(dir)}: before Bash`]);
      expect(git(dir, ['show', `${listCheckpoints(dir)[0].id}:a.txt`])).toBe('worker');
    });

    it('is recorded in a linked worktree the prompt did not start in', async () => {
      const dir = gitRepo();
      const home = tempDir('omc-auto-home-');
      const linked = join(tempDir('omc-auto-wt-'), 'wt');
      git(dir, ['worktree', 'add', '-q', linked]);
      await userTurn(dir, home, { OMC_PRESERVE_DIRTY: '1' }, 'fix', []);
      writeFileSync(join(linked, 'a.txt'), 'subagent\n');

      await runHook(PRE_TOOL_ENFORCER, { session_id: 's1', agent_id: 'ag1', cwd: linked, ...make }, linked, hookEnv(home, { OMC_PRESERVE_DIRTY: '1' }));

      expect(labels(dir)).toEqual([`work s1/ag1 in ${basename(linked)}: before Bash`]);
      expect(git(dir, ['show', `${listCheckpoints(dir)[0].id}:a.txt`])).toBe('subagent');
    });
  });

  describe('with OMC_PRESERVE_DIRTY unset, the work before a program call', () => {
    const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
    const bash = (command: string) => ({ tool_name: 'Bash', tool_input: { command } });

    function dirtyRepo(): string {
      const dir = gitRepo();
      writeFileSync(join(dir, 'a.txt'), 'later work\n');
      return dir;
    }

    function writeState(dir: string, file: string, state: Record<string, unknown>): void {
      const path = join(dir, '.omc', 'state', file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(state));
    }

    /** A repository with uncommitted work, in which session s1 runs ralph. */
    function repoInRun(): string {
      const dir = dirtyRepo();
      writeState(dir, 'sessions/s1/ralph-state.json', { active: true, session_id: 's1', started_at: hoursAgo(0) });
      return dir;
    }

    interface ProgramCall {
      cwd?: string;
      env?: Record<string, string>;
      tool?: Record<string, unknown>;
    }

    /** What the work points of a repository hold in a.txt after session s1 called a program. */
    async function savedIn(dir: string, { cwd = dir, env = {}, tool = bash('make') }: ProgramCall = {}): Promise<string[]> {
      const hook = await runHook(PRE_TOOL_ENFORCER, { session_id: 's1', cwd, ...tool }, cwd, { ...hookEnv(tempDir('omc-auto-home-'), env), ...env });
      expect(hook.code).toBe(0);
      const points = listCheckpoints(dir).filter((entry) => entry.label.startsWith('work s1/'));
      return points.map((entry) => git(dir, ['show', `${entry.id}:a.txt`]));
    }

    it.each([
      ['a ralph run', 'sessions/s1/ralph-state.json', { session_id: 's1', started_at: hoursAgo(0) }],
      ['an autopilot run', 'sessions/s1/autopilot-state.json', { session_id: 's1', started_at: hoursAgo(0) }],
      ['an ultragoal run', 'sessions/s1/ultragoal-state.json', { session_id: 's1', started_at: hoursAgo(0) }],
      ['a team run', 'sessions/s1/team-state.json', { _meta: { sessionId: 's1' } }],
      ['a graph run', 'graph-runs/r1.json', { pid: process.pid, started_at: hoursAgo(0) }],
      ['a run of this session whose state is three days old', 'sessions/s1/ralph-state.json', { session_id: 's1', started_at: hoursAgo(72) }],
      ['a run whose old state names this session the way state_write does', 'sessions/s1/autopilot-state.json', { last_checked_at: hoursAgo(3), _meta: { sessionId: 's1' } }],
      ['a run an hour old that names no session', 'ralph-state.json', { started_at: hoursAgo(1) }],
      ['a run state_write recorded an hour ago without a session', 'autopilot-state.json', { _meta: { updatedAt: hoursAgo(1) } }],
      ['a run of this session in a phase that has not ended', 'sessions/s1/autopilot-state.json', { session_id: 's1', started_at: hoursAgo(0), current_phase: 'execution' }],
      ['a new run whose state still has the completion time of the last one', 'sessions/s1/team-state.json', { session_id: 's1', started_at: hoursAgo(0), current_phase: 'team-plan', completed_at: hoursAgo(1) }],
    ])('is saved in %s', async (_name, file, state) => {
      const dir = dirtyRepo();
      writeState(dir, file, { active: true, ...state });
      expect(await savedIn(dir)).toEqual(['later work']);
    });

    it.each([
      ['a run of another session', 'sessions/s2/ralph-state.json', { active: true, session_id: 's2', started_at: hoursAgo(0) }],
      ['a run of another session in the shared state file', 'ralph-state.json', { active: true, session_id: 's2', started_at: hoursAgo(0) }],
      ['a finished run of this session', 'sessions/s1/ralph-state.json', { active: false, session_id: 's1', started_at: hoursAgo(0) }],
      ['a run three hours old that names no session', 'ralph-state.json', { active: true, started_at: hoursAgo(3) }],
      ['a run state_write recorded three hours ago without a session', 'autopilot-state.json', { active: true, _meta: { updatedAt: hoursAgo(3) } }],
      ['a run that names neither a session nor a time', 'team-state.json', { active: true }],
      ['a run of this session that completed', 'sessions/s1/ralph-state.json', { active: true, session_id: 's1', started_at: hoursAgo(1), completed_at: hoursAgo(0) }],
      ['a run of this session in the complete phase', 'sessions/s1/autopilot-state.json', { active: true, session_id: 's1', started_at: hoursAgo(1), current_phase: 'complete' }],
      ['a team run in the terminated phase', 'sessions/s1/team-state.json', { active: true, session_id: 's1', started_at: hoursAgo(1), current_phase: 'terminated' }],
      ['a team run whose phase is cancel', 'sessions/s1/team-state.json', { active: true, session_id: 's1', started_at: hoursAgo(1), phase: 'cancel' }],
      ['an ultragoal marked all_done', 'sessions/s1/ultragoal-state.json', { active: true, session_id: 's1', started_at: hoursAgo(1), all_done: true }],
      ['an ultragoal marked done', 'sessions/s1/ultragoal-state.json', { active: true, session_id: 's1', started_at: hoursAgo(1), done: true }],
      ['a run without a session that completed', 'ralph-state.json', { active: true, started_at: hoursAgo(1), completed_at: hoursAgo(0) }],
    ])('is not saved for %s', async (_name, file, state) => {
      const dir = dirtyRepo();
      writeState(dir, file, state);
      expect(await savedIn(dir)).toEqual([]);
    });

    it('is saved in the session that leads a team of `omc team`, which writes no team-state.json', async () => {
      const dir = dirtyRepo();
      writeState(dir, 'team/a-other/config.json', { leader_session_id: 's2' });
      writeState(dir, 'team/b-own/config.json', { leader_session_id: 's1' });
      writeState(dir, 'ralph-state.json', { active: true, updated_at: { toString: null } });
      expect(await savedIn(dir)).toEqual(['later work']);
    });

    it('is not saved for a team that another session leads, nor for one that stopped and kept its files', async () => {
      const dir = dirtyRepo();
      writeState(dir, 'team/a-other/config.json', { leader_session_id: 's2' });
      writeState(dir, 'team/b-stopped/config.json', { leader_session_id: 's1', lifecycle_state: 'stopped' });
      expect(await savedIn(dir)).toEqual([]);
    });

    it('is saved after a cd to a repository whose team directory cannot be read', async () => {
      const dir = dirtyRepo();
      writeState(dir, 'team', {});
      expect(await savedIn(dir, { env: { CLAUDE_PROJECT_DIR: repoInRun() } })).toEqual(['later work']);
    });

    it('is saved in a fresh run that names no session, also after a run of the same mode ended in this session', async () => {
      const dir = dirtyRepo();
      writeState(dir, 'sessions/s1/ralph-state.json', { active: false, session_id: 's1', started_at: hoursAgo(1) });
      writeState(dir, 'ralph-state.json', { active: true, started_at: hoursAgo(0) });
      expect(await savedIn(dir)).toEqual(['later work']);
    });

    it('is not saved after the run ended when an old copy in the shared state file still names this session', async () => {
      const dir = dirtyRepo();
      writeState(dir, 'sessions/s1/ralph-state.json', { active: false, session_id: 's1', started_at: hoursAgo(1) });
      writeState(dir, 'ralph-state.json', { active: true, session_id: 's1', started_at: hoursAgo(1) });
      expect(await savedIn(dir)).toEqual([]);
    });

    it('is saved without a run with OMC_PRESERVE_DIRTY=require, unless OMC_AUTO_CHECKPOINT=0', async () => {
      expect(await savedIn(dirtyRepo(), { env: { OMC_PRESERVE_DIRTY: 'require' } })).toEqual(['later work']);
      expect(await savedIn(dirtyRepo(), { env: { OMC_PRESERVE_DIRTY: 'require', OMC_AUTO_CHECKPOINT: '0' } })).toEqual([]);
    });

    it('is not saved without a run', async () => {
      expect(await savedIn(dirtyRepo())).toEqual([]);
    });

    it.each(['OMC_TEAM_WORKER', 'OMX_TEAM_WORKER'])('is saved in a team worker (%s), whose session has no state of the run', async (name) => {
      expect(await savedIn(dirtyRepo(), { env: { [name]: 't/worker-1' } })).toEqual(['later work']);
    });

    it('is saved during a run when the variable is empty', async () => {
      expect(await savedIn(repoInRun(), { env: { OMC_PRESERVE_DIRTY: '' } })).toEqual(['later work']);
    });

    it.each([
      ['OMC_PRESERVE_DIRTY', '0'],
      ['OMC_PRESERVE_DIRTY', 'off'],
      ['OMC_AUTO_CHECKPOINT', '0'],
    ])('is not saved during a run, nor in a team worker, with %s=%s', async (name, value) => {
      expect(await savedIn(repoInRun(), { env: { [name]: value } })).toEqual([]);
      expect(await savedIn(dirtyRepo(), { env: { [name]: value, OMC_TEAM_WORKER: 't/worker-1' } })).toEqual([]);
    });

    it('is saved after a cd to another repository, where the state of the run is not found', async () => {
      const env = { CLAUDE_PROJECT_DIR: repoInRun() };
      expect(await savedIn(dirtyRepo(), { env })).toEqual(['later work']);
    });

    it('is saved in the project when the tool server runs the program and the shell is outside git', async () => {
      const project = repoInRun();
      const tool = { tool_name: 'mcp__t__sandbox_run', tool_input: {} };
      expect(await savedIn(project, { cwd: tempDir('omc-auto-plain-'), env: { CLAUDE_PROJECT_DIR: project }, tool })).toEqual(['later work']);
    });

    it('is saved in the project and in the repository the shell moved to when the tool server runs the program', async () => {
      const project = repoInRun();
      const shell = dirtyRepo();
      const tool = { tool_name: 'mcp__t__sandbox_run', tool_input: {} };
      expect(await savedIn(project, { cwd: shell, env: { CLAUDE_PROJECT_DIR: project }, tool })).toEqual(['later work']);
      expect(listCheckpoints(shell).map((entry) => entry.label)).toEqual([`work s1/main in ${basename(shell)}: before sandbox_run`]);
    });

    it('is saved as a work point only: the git guard makes no copy of its own', async () => {
      const dir = repoInRun();
      const tool = bash('git reset --hard');
      const env = { OMC_GIT_GUARDRAILS: '0' };
      expect(await savedIn(dir, { env, tool })).toEqual(['later work']);

      const guard = await runHook(GIT_GUARDRAILS, { session_id: 's1', cwd: dir, ...tool }, dir, hookEnv(tempDir('omc-auto-home-'), env));

      expect(guard.code).toBe(0);
      expect(existsSync(join(dir, '.git', 'omc-preserve'))).toBe(false);
      expect(git(dir, ['for-each-ref', 'refs/omc/preserve'])).toBe('');
    });

    it('does not stop the call or the point of its turn when the state of the run cannot be read', async () => {
      const dir = dirtyRepo();
      writeState(dir, 'sessions/s1/ralph-state.json/not-a-file', {});
      writeState(dir, 'graph-runs', {});
      const env = { CLAUDE_PROJECT_DIR: join(tempDir('omc-auto-plain-'), 'gone') };

      await userTurn(dir, tempDir('omc-auto-home-'), env, 'fix bug', [bash('make')]);

      expect(listCheckpoints(dir).map((entry) => entry.label)).toEqual(['auto t1 s1/main: fix bug']);
    });
  });

  it('creates nothing while OMC_AUTO_CHECKPOINT=0', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');

    await userTurn(dir, home, { OMC_AUTO_CHECKPOINT: '0' }, 'fix bug', [WRITE_A, BASH_AG1]);

    expect(listCheckpoints(dir)).toHaveLength(0);
  });

  it('adds no ref when the next turn finds the tree unchanged', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');

    await userTurn(dir, home, { OMC_AUTO_CHECKPOINT: '1' }, 'first', [WRITE_A]);
    await userTurn(dir, home, { OMC_AUTO_CHECKPOINT: '1' }, 'second', [WRITE_A]);

    expect(listCheckpoints(dir)).toHaveLength(1);
  });

  it('keeps only the newest auto checkpoints on the next write, and never prunes other labels', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');
    createCheckpoint(dir, 'manual');
    createCheckpoint(dir, 'manual two');
    for (let turn = 1; turn <= 60; turn++) {
      writeFileSync(join(dir, 'a.txt'), `turn ${turn}\n`);
      createCheckpoint(dir, `auto t${turn} main: task`);
    }

    await userTurn(dir, home, { OMC_AUTO_CHECKPOINT: '1' }, 'last', [WRITE_A]);

    const labels = listCheckpoints(dir).map((entry) => entry.label);
    expect(labels.filter((label) => label.startsWith('auto ')).length).toBe(50);
    expect(labels.filter((label) => label === 'manual' || label === 'manual two')).toHaveLength(2);
  }, 180_000);

  it('honours OMC_AUTO_CHECKPOINT_KEEP', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');
    for (let turn = 1; turn <= 4; turn++) {
      writeFileSync(join(dir, 'a.txt'), `turn ${turn}\n`);
      createCheckpoint(dir, `auto t${turn} main: task`);
    }

    await userTurn(dir, home, { OMC_AUTO_CHECKPOINT: '1', OMC_AUTO_CHECKPOINT_KEEP: '2' }, 'last', [WRITE_A]);

    expect(listCheckpoints(dir).filter((entry) => entry.label.startsWith('auto '))).toHaveLength(2);
  });
});

describe('automatic checkpoint switch, read-only skip, secrets and undo', () => {
  it('reads OMC_AUTO_CHECKPOINT: 0 turns it off, 1 turns it on outside git, unset is on only in git', () => {
    const repo = gitRepo();
    const plain = tempDir('omc-auto-plain-');
    expect(autoCheckpointsOn(repo, {})).toBe(true);
    expect(autoCheckpointsOn(repo, { OMC_AUTO_CHECKPOINT: '0' })).toBe(false);
    expect(autoCheckpointsOn(plain, {})).toBe(false);
    expect(autoCheckpointsOn(plain, { OMC_AUTO_CHECKPOINT: '1' })).toBe(true);
  });

  it('is on by default in a git repository', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');

    await userTurn(dir, home, {}, 'fix bug', [WRITE_A]);

    expect(listCheckpoints(dir).map((entry) => entry.label)).toEqual(['auto t1 s1/main: fix bug']);
  });

  it('takes no point for a read-only Bash call; the turn takes its point at its first write', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');
    const readOnly = { tool_name: 'Bash', agent_id: 'ag1', tool_input: { command: 'cat a.txt' } };
    const writing = { tool_name: 'Bash', agent_id: 'ag1', tool_input: { command: 'echo x > a.txt' } };

    await userTurn(dir, home, {}, 'look', [readOnly]);
    expect(listCheckpoints(dir)).toHaveLength(0);
    await userTurn(dir, home, {}, 'fix', [readOnly, writing]);

    expect(listCheckpoints(dir).map((entry) => entry.label)).toEqual(['auto t2 s1/ag1: fix']);
  });

  it.each([['/bin/cat a.txt'], ['grep "f(" a.txt']])('takes no point for the read-only Bash call %s', async (command) => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');

    await userTurn(dir, home, {}, 'look', [{ tool_name: 'Bash', agent_id: 'ag1', tool_input: { command } }]);

    expect(listCheckpoints(dir)).toHaveLength(0);
  });

  it('matches read-only Bash texts: reads and descriptor redirections only', () => {
    expect(bashOnlyReads('cat a.txt')).toBe(true);
    expect(bashOnlyReads('grep -r foo . 2>/dev/null')).toBe(true);
    expect(bashOnlyReads('cat a.txt > x')).toBe(false);
    expect(bashOnlyReads('grep "f(" a.js')).toBe(true);
    expect(bashOnlyReads("grep 'f(' a.js")).toBe(true);
    expect(bashOnlyReads('/bin/cat a.txt')).toBe(true);
    expect(bashOnlyReads('/usr/bin/grep -r foo . 2>/dev/null')).toBe(true);
    expect(bashOnlyReads('/bin/rm a.txt')).toBe(false);
    expect(bashOnlyReads('/tmp/cat a.txt')).toBe(false);
    expect(bashOnlyReads('/usr/local/bin/cat a.txt')).toBe(false);
    expect(bashOnlyReads('cat "a(" ; (rm a.txt)')).toBe(false);
    expect(bashOnlyReads('grep "x" ( rm a.txt')).toBe(false);
    expect(bashOnlyReads('ls *(e:"rm a.txt":)')).toBe(false);
    expect(bashOnlyReads('ls | sh')).toBe(false);
    expect(bashOnlyReads('./ls')).toBe(false);
    expect(bashOnlyReads('cat a.txt | scripts/grep x')).toBe(false);
    expect(bashOnlyReads('echo $(rm x)')).toBe(false);
    expect(bashOnlyReads('ls -la | grep "a b" 2>&1')).toBe(true);
  });

  // The shell runs or writes something here that the words the parser sees do not show.
  it.each([
    ['a here-document whose end word is split over two lines', 'cat <<EOF\nEO\\\nF\nrm a.txt\nEOF'],
    ['a here-document operator split over two lines', '<<\\\n cat rm a.txt\ncat'],
    ['a here-document whose end word has a carriage return', "cat <<EOF\nEOF\r\ncat '\nEOF\nrm a.txt\n#'"],
    ['more substitutions than the parser reads', `cat ${'<(ls) '.repeat(63)}<(rm a.txt)`],
    ['a file name that starts like a descriptor', 'cat a.txt >&1" intro.md"'],
    ['a zsh glob qualifier that runs a command', "ls *(e:'rm a.txt':)"],
  ])('does not take %s for a read', (_, command) => {
    expect(bashOnlyReads(command)).toBe(false);
  });

  it('leaves untracked files that look like secrets out of the snapshot', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');
    writeFileSync(join(dir, '.env'), 'TOKEN=abc\n');
    writeFileSync(join(dir, 'notes.txt'), 'notes\n');

    await userTurn(dir, home, {}, 'notes', [{ tool_name: 'Write', tool_input: { file_path: 'notes.txt' } }]);

    const [point] = listCheckpoints(dir);
    const files = git(dir, ['ls-tree', '-r', '--name-only', point.id]).split('\n');
    expect(files).toContain('notes.txt');
    expect(files).not.toContain('.env');
  });

  it('gives the timeout notice once per session', async () => {
    const dir = gitRepo();
    const stateDir = tempDir('omc-auto-state-');
    await onTurn({ sessionId: 's1', prompt: 'fix bug', cwd: dir, stateDir });
    const first = await onPreTool({ sessionId: 's1', toolName: 'Write', agentId: 'ag1', cwd: dir, stateDir, timeoutMs: 0 });
    await onTurn({ sessionId: 's1', prompt: 'again', cwd: dir, stateDir });
    const second = await onPreTool({ sessionId: 's1', toolName: 'Write', agentId: 'ag1', cwd: dir, stateDir, timeoutMs: 0 });

    expect(first).toBe(AUTO_CHECKPOINT_TIMEOUT_NOTICE);
    expect(second).toBeUndefined();
  });

  it('names the directory whose turn point the time limit of the call skipped', async () => {
    const dir = gitRepo();
    const other = gitRepo();
    const stateDir = tempDir('omc-auto-state-');
    vi.stubEnv('OMC_AUTO_CHECKPOINT', '1');
    vi.stubEnv('CLAUDE_PROJECT_DIR', '');
    try {
      await onTurn({ sessionId: 's1', prompt: 'fix bug', cwd: dir, stateDir });
      // The server tool writes in `other`, so the call takes a point in `dir` first and then in `other`.
      const notice = await onPreTool({ sessionId: 's1', toolName: 'mcp__t__python_repl', agentId: 'ag1', input: { projectDir: other }, cwd: dir, stateDir, timeoutMs: 0 });
      expect(notice).toContain(AUTO_CHECKPOINT_TIMEOUT_NOTICE);
      expect(notice).toContain(`skipped the checkpoint of ${other}`);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  describe('work points (OMC_PRESERVE_DIRTY=1)', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });

    function dirtyRepo() {
      vi.stubEnv('OMC_PRESERVE_DIRTY', '1');
      vi.stubEnv('CLAUDE_PROJECT_DIR', '');
      const dir = gitRepo();
      writeFileSync(join(dir, 'a.txt'), 'later work\n');
      return { dir, call: { sessionId: 's1', cwd: dir, stateDir: join(tempDir('omc-auto-state-'), 'state'), toolName: 'Bash', command: 'npm test' } };
    }

    it('tells the user of every failed snapshot, and waits five minutes before the next try', async () => {
      const { dir, call } = dirtyRepo();
      const start = Date.now();
      expect(await saveWork({ ...call, timeoutMs: 0 })).toContain(WORK_POINT_FAILED_NOTICE);
      expect(await saveWork(call)).toBeUndefined();
      expect(listCheckpoints(dir)).toHaveLength(0);

      const clock = vi.spyOn(Date, 'now').mockReturnValue(start + 6 * 60 * 1000);
      expect(await saveWork({ ...call, timeoutMs: 0 })).toContain(WORK_POINT_FAILED_NOTICE);
      clock.mockReturnValue(start + 12 * 60 * 1000);
      expect(await saveWork(call)).toBeUndefined();
      expect(listCheckpoints(dir)).toHaveLength(1);
    });

    it('names the directory whose work point the time limit of the call skipped', async () => {
      const { dir, call } = dirtyRepo();
      const other = gitRepo();
      writeFileSync(join(other, 'a.txt'), 'other work\n');
      const notice = await saveWork({ ...call, toolName: 'mcp__t__python_repl', input: { projectDir: other }, timeoutMs: 0 });
      expect(notice).toContain(`skipped the checkpoint of ${dir}`);
    });

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('tells the user when a file git cannot read stops the snapshot', async () => {
      const { dir, call } = dirtyRepo();
      writeFileSync(join(dir, 'locked.bin'), 'x');
      chmodSync(join(dir, 'locked.bin'), 0o000);
      expect(await saveWork(call)).toContain('locked.bin');
    });

    it('leaves an untracked file over the copy limit out of a work point, and names it; a manual point keeps it', async () => {
      const { dir, call } = dirtyRepo();
      vi.stubEnv('OMC_PRESERVE_MAX_BYTES', '1024');
      writeFileSync(join(dir, 'big.bin'), 'x'.repeat(4096));
      const notice = await saveWork(call);
      expect(notice).toContain('big.bin');
      expect(notice).toContain('1024 bytes');
      const [point] = listCheckpoints(dir);
      expect(git(dir, ['ls-tree', '-r', '--name-only', point.id])).toBe('a.txt');

      // The file grows: the work point of the same tree is reused, so the file is not copied again.
      writeFileSync(join(dir, 'big.bin'), 'y'.repeat(8192));
      expect(await saveWork(call)).toBeUndefined();
      expect(listCheckpoints(dir)).toHaveLength(1);

      // A file within the limit is in the next point. The big one is still left out, but it was named already: no notice repeats it.
      writeFileSync(join(dir, 'small.txt'), 'small\n');
      expect(await saveWork(call)).toBeUndefined();
      expect(await saveWork(call)).toBeUndefined();
      // The dates count whole seconds, so the new point is told apart by its id, not by its place in the list.
      const added = listCheckpoints(dir).find((entry) => entry.id !== point.id);
      expect(git(dir, ['ls-tree', '-r', '--name-only', added!.id]).split('\n')).toEqual(['a.txt', 'small.txt']);

      // A manual point is not limited.
      const manual = createCheckpoint(dir, 'manual');
      expect(git(dir, ['ls-tree', '-r', '--name-only', manual])).toContain('big.bin');
    });

    it('keeps a file a work point left out for its size through a rollback to that point, and refuses --path on it', async () => {
      const { dir, call } = dirtyRepo();
      vi.stubEnv('OMC_PRESERVE_MAX_BYTES', '1024');
      writeFileSync(join(dir, 'big.bin'), 'x'.repeat(4096));
      expect(await saveWork(call)).toContain('big.bin');
      const [point] = listCheckpoints(dir);
      expect(diffCheckpoint(dir, point.id)).toContainEqual({ status: 'O', path: 'big.bin' });
      expect(() => rollbackToCheckpoint(dir, point.id, false, { paths: ['big.bin'] })).toThrow('is not in the checkpoint');
      expect(rollbackToCheckpoint(dir, point.id, true).kept).toEqual(['big.bin']);
      expect(readFileSync(join(dir, 'big.bin'), 'utf8')).toBe('x'.repeat(4096));
    });

    it('keeps a left-out file that git tracks (staged, or committed) on disk, byte for byte, for a directory and the whole tree', async () => {
      const body = 'y'.repeat(4096);
      for (const committed of [false, true]) {
        const { dir, call } = dirtyRepo();
        vi.stubEnv('OMC_PRESERVE_MAX_BYTES', '1024');
        mkdirSync(join(dir, 'data'));
        writeFileSync(join(dir, 'data', 'big.bin'), body);
        expect(await saveWork(call)).toContain('data/big.bin');
        git(dir, ['add', 'data/big.bin']);
        if (committed) git(dir, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'big']);
        const [point] = listCheckpoints(dir);
        rollbackToCheckpoint(dir, point.id, false, { paths: ['data'] });
        expect(readFileSync(join(dir, 'data', 'big.bin'), 'utf8')).toBe(body);
        rollbackToCheckpoint(dir, point.id, true);
        expect(readFileSync(join(dir, 'data', 'big.bin'), 'utf8')).toBe(body);
      }
    });

    it('names a file a later point leaves out once, and the newest point keeps both files on a rollback', async () => {
      const { dir, call } = dirtyRepo();
      vi.stubEnv('OMC_PRESERVE_MAX_BYTES', '1024');
      writeFileSync(join(dir, 'big.bin'), 'x'.repeat(4096));
      expect(await saveWork(call)).toContain('big.bin');
      writeFileSync(join(dir, 'big2.bin'), 'x'.repeat(4096));
      expect(await saveWork(call)).toContain('big2.bin');
      expect(await saveWork(call)).toBeUndefined();
      // Two points of one second can share their date: the newest is the one that names big2.bin as left out.
      const newest = listCheckpoints(dir).map((entry) => entry.id).find((id) => diffCheckpoint(dir, id).some((change) => change.path === 'big2.bin' && change.status === 'O'));
      expect(newest).toBeDefined();
      expect(rollbackToCheckpoint(dir, newest!, true).kept.slice().sort()).toEqual(['big.bin', 'big2.bin']);
      expect(readFileSync(join(dir, 'big2.bin'), 'utf8')).toBe('x'.repeat(4096));
    });

    it('keeps the notice of a failed copy when its pause cannot be written (full disk)', async () => {
      const { dir, call } = dirtyRepo();
      const { writePath } = await resolveSessionStatePathsForHook(dir, 'work-point', 's1', {
        fileName: 'work-point.json',
        omcRoot: dirname(call.stateDir),
        hashInvalidSessionId: true,
      });
      // The state is written through `<file>.<pid>.tmp`; a directory under that name makes the write fail the way a full disk does.
      mkdirSync(`${writePath}.${process.pid}.tmp`, { recursive: true });
      const notice = await saveWork({ ...call, timeoutMs: 0 });
      expect(notice).toContain(WORK_POINT_FAILED_BRIEF_NOTICE);
      expect(notice).not.toContain('does not try again');
    });

    it('warns before a rollback outside git that would discard what only a work point holds', async () => {
      const dir = tempDir('omc-auto-shadow-');
      writeFileSync(join(dir, 'f.txt'), 'A\n');
      const user = createCheckpoint(dir, 'manual', { shadowFallback: true });
      // The dates count whole seconds: the work point must be the newest ref.
      await new Promise((resolve) => setTimeout(resolve, 1100));
      writeFileSync(join(dir, 'f.txt'), 'B\n');
      recordWorkPoint(dir, 'work s1/main: before Bash', { shadowFallback: true });

      expect(isWorktreeDirty(dir, { shadowFallback: true })).toBe(true);
      expect(() => rollbackToCheckpoint(dir, user, false, { shadowFallback: true })).toThrow(/uncommitted changes/);
      expect(readFileSync(join(dir, 'f.txt'), 'utf8')).toBe('B\n');
    });

    /** The shadow repository of a directory outside git, as shadowRepo names it. */
    const shadowGitDir = (dir: string) => join(getGlobalOmcStateRoot(), 'checkpoints', `${createHash('sha256').update(dir).digest('hex').slice(0, 32)}.git`);

    it('leaves the lock of a gc that a live process holds, and the prune does not fail on it', () => {
      const dir = tempDir('omc-auto-shadow-');
      writeFileSync(join(dir, 'a.txt'), 'a\n');
      createCheckpoint(dir, 'one', { shadowFallback: true });
      createCheckpoint(dir, 'two', { shadowFallback: true });
      // git gc refuses to run while this lock names a running process; this test process is one.
      writeFileSync(join(shadowGitDir(dir), 'gc.pid'), `${process.pid} ${hostname()}\n`);

      expect(pruneCheckpoints(dir, { prefix: '', keep: 0, maxAgeMs: 0, shadowFallback: true })).toBe(2);
      expect(existsSync(join(shadowGitDir(dir), 'gc.pid'))).toBe(true);
    });

    it.skipIf(process.platform === 'win32')('removes the lock and the packs a killed gc left, once the gc has ended', () => {
      const dir = tempDir('omc-auto-shadow-');
      writeFileSync(join(dir, 'a.txt'), 'a\n');
      createCheckpoint(dir, 'one', { shadowFallback: true });
      createCheckpoint(dir, 'two', { shadowFallback: true });
      const gitDir = shadowGitDir(dir);
      // A stand-in for the gc of the shadow repository, killed while it writes a pack: it leaves its lock and a temporary pack, as git does.
      const bin = tempDir('omc-auto-bin-');
      const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
      writeFileSync(join(bin, 'git'), `#!/bin/sh
case " $* " in *" gc "*)
  printf '%s %s\\n' "$$" '${hostname()}' > '${join(gitDir, 'gc.pid')}'
  echo x > '${join(gitDir, 'objects', 'pack', 'tmp_pack_killed')}'
  kill -KILL $$ ;;
esac
exec '${realGit}' "$@"
`);
      chmodSync(join(bin, 'git'), 0o755);
      vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);

      expect(() => pruneCheckpoints(dir, { prefix: '', keep: 0, maxAgeMs: 0, shadowFallback: true })).toThrow(/git gc failed/);
      expect(existsSync(join(gitDir, 'gc.pid'))).toBe(false);
      expect(existsSync(join(gitDir, 'objects', 'pack', 'tmp_pack_killed'))).toBe(false);
    });

    it.each([
      'Monitor',
      'mcp__t__sandbox_run',
      'mcp__plugin_oh-my-claudecode_t__sandbox_batch',
      'mcp__plugin_oh-my-claudecode_t__research_exec',
      'mcp__t__debug',
      'mcp__t__acp_run',
    ])('covers %s', async (toolName) => {
      const { dir, call } = dirtyRepo();
      await saveWork({ ...call, toolName });
      expect(listCheckpoints(dir)).toHaveLength(1);
    });

    it.each([
      ['acp_run', 'cwd'],
      ['debug', 'cwd'],
      ['python_repl', 'projectDir'],
    ])('saves the repository that %s names in %s, and the one of the session', async (tool, field) => {
      const { dir, call } = dirtyRepo();
      const other = gitRepo();
      writeFileSync(join(other, 'a.txt'), 'work in the other repository\n');
      const hook = (cwd: string) => runHook(
        PRE_TOOL_ENFORCER,
        { session_id: 's1', cwd, tool_name: `mcp__t__${tool}`, tool_input: { [field]: other } },
        cwd,
        hookEnv(tempDir('omc-auto-home-'), { OMC_PRESERVE_DIRTY: '1' }),
      );
      await hook(dir);
      const saved = () => listCheckpoints(other).filter((entry) => entry.label.startsWith('work '));
      expect(saved()).toHaveLength(1);
      // The shell of the session is in its own repository, which is saved too.
      expect(listCheckpoints(dir).filter((entry) => entry.label.startsWith('work '))).toHaveLength(1);

      // The session itself needs no repository.
      writeFileSync(join(other, 'a.txt'), 'more work in the other repository\n');
      await hook(tempDir('omc-auto-plain-'));
      expect(saved()).toHaveLength(2);

      // A relative path starts at the project directory, where the tool server runs, also after a cd in the session.
      vi.stubEnv('CLAUDE_PROJECT_DIR', dir);
      mkdirSync(join(dir, 'sub'));
      expect(await saveWork({ ...call, cwd: other, toolName: tool, input: { [field]: 'sub' } })).toBeUndefined();
      expect(listCheckpoints(dir).filter((entry) => entry.label.startsWith('work '))).toHaveLength(1);
    });

    it.each([
      ['Bash', 'shell'],
      ['Monitor', 'shell'],
      ['PowerShell', 'shell'],
      ['mcp__t__sandbox_run', 'project and shell'],
      ['mcp__t__sandbox_batch', 'project and shell'],
      ['mcp__t__research_exec', 'project and shell'],
      ['mcp__t__debug', 'project and shell'],
      ['mcp__t__acp_run', 'project and shell'],
      ['mcp__t__python_repl', 'project and shell'],
    ])('after a cd to another repository, %s saves the %s', async (toolName, saved) => {
      const { dir: project } = dirtyRepo();
      const { dir: shell } = dirtyRepo();
      const env = hookEnv(tempDir('omc-auto-home-'), { OMC_PRESERVE_DIRTY: '1', CLAUDE_PROJECT_DIR: project });
      await runHook(PRE_TOOL_ENFORCER, { session_id: 's1', cwd: shell, tool_name: toolName, tool_input: { command: 'npm test' } }, shell, env);
      const points = (dir: string) => listCheckpoints(dir).filter((entry) => entry.label.startsWith('work ')).length;
      const expected = saved === 'shell' ? { project: 0, shell: 1 } : { project: 1, shell: 1 };
      expect({ project: points(project), shell: points(shell) }).toEqual(expected);
    });

    it.each(['no-such-directory', 'a.txt', 'x'.repeat(300)])('saves the repository of the session when a call names %s as its directory', async (cwd) => {
      const { dir, call } = dirtyRepo();
      expect(await saveWork({ ...call, toolName: 'mcp__t__acp_run', input: { cwd: join(dir, cwd) } })).toBeUndefined();
      expect(listCheckpoints(dir)).toHaveLength(1);
    });

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('saves the repository of the session when a call names a directory that cannot be entered', async () => {
      const { dir, call } = dirtyRepo();
      const closed = join(tempDir('omc-auto-closed-'), 'closed');
      mkdirSync(join(closed, '.git'), { recursive: true });
      chmodSync(closed, 0o000);
      try {
        expect(await saveWork({ ...call, toolName: 'mcp__t__acp_run', input: { cwd: closed } })).toBeUndefined();
      } finally {
        chmodSync(closed, 0o700);
      }
      expect(listCheckpoints(dir)).toHaveLength(1);
    });

    it.skipIf(process.platform === 'win32')('makes the shadow repository again when the time limit cut its creation short', () => {
      const dir = tempDir('omc-auto-plain-');
      vi.stubEnv('OMC_STATE_DIR', '');
      vi.stubEnv('HOME', tempDir('omc-auto-home-'));
      mkdirSync(join(dir, 'node_modules'));
      writeFileSync(join(dir, 'node_modules', 'm.js'), 'm\n');
      writeFileSync(join(dir, 'a.txt'), 'a\n');
      const bin = tempDir('omc-auto-bin-');
      const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
      writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" config core.bare false "*) sleep 20 >/dev/null 2>&1 ;; esac\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
      const path = process.env.PATH ?? '';
      vi.stubEnv('PATH', `${bin}:${path}`);
      expect(() => recordWorkPoint(dir, 'work s1/main: before Bash', { shadowFallback: true, timeoutMs: 2000 })).toThrow(/timed out|time limit/);
      vi.stubEnv('PATH', path);

      const id = createCheckpoint(dir, 'after', { shadowFallback: true });
      const [state] = readdirSync(process.env.HOME!, { recursive: true, encoding: 'utf8' }).filter((name) => /checkpoints[\\/][0-9a-f]{32}\.git$/.test(name));
      expect(git(join(process.env.HOME!, state), ['ls-tree', '-r', '--name-only', id])).toBe('a.txt');
    });

    it.each(['sandbox_run', 'sandbox_batch', 'research_exec'])('reads no directory from the input of %s, which has no argument for one', async (tool) => {
      const { dir, call } = dirtyRepo();
      const { dir: other } = dirtyRepo();
      const input = { undefined: other, cwd: other, projectDir: other };
      expect(await saveWork({ ...call, toolName: `mcp__t__${tool}`, input })).toBeUndefined();
      expect([listCheckpoints(dir).length, listCheckpoints(other).length]).toEqual([1, 0]);
    });

    it('saves the repository of the shell when the project directory is gone', async () => {
      const { dir, call } = dirtyRepo();
      vi.stubEnv('CLAUDE_PROJECT_DIR', join(dir, 'removed-worktree'));
      expect(await saveWork({ ...call, toolName: 'mcp__t__sandbox_run' })).toBeUndefined();
      expect(listCheckpoints(dir)).toHaveLength(1);
    });

    it('completes a shadow repository that was left without HEAD', () => {
      const dir = tempDir('omc-auto-plain-');
      vi.stubEnv('OMC_STATE_DIR', '');
      vi.stubEnv('OMC_HOME', join(tempDir('omc-auto-home-'), 'omc-home'));
      mkdirSync(join(dir, 'node_modules'));
      writeFileSync(join(dir, 'node_modules', 'm.js'), 'm\n');
      writeFileSync(join(dir, 'a.txt'), 'a\n');
      const save = () => createCheckpoint(dir, 'point', { shadowFallback: true });
      save();
      const states = join(process.env.OMC_HOME!, 'state', 'checkpoints');
      const [name] = readdirSync(states);
      const shadow = join(states, name);
      rmSync(shadow, { recursive: true });
      mkdirSync(join(shadow, 'hooks'), { recursive: true });
      writeFileSync(join(shadow, 'description'), 'left by a killed git init\n');

      expect(git(shadow, ['ls-tree', '-r', '--name-only', save()])).toBe('a.txt');
      expect(readdirSync(states)).toEqual([name]);
    });

    it.skipIf(process.platform === 'win32').each([
      ['fails', 'exit 1'],
      ['goes on', ''],
    ])('keeps the points of both sessions when the creation of the shadow repository %s after another one was first', (_name, end) => {
      const dir = tempDir('omc-auto-plain-');
      vi.stubEnv('OMC_STATE_DIR', '');
      vi.stubEnv('HOME', tempDir('omc-auto-home-'));
      mkdirSync(join(dir, 'node_modules'));
      writeFileSync(join(dir, 'node_modules', 'm.js'), 'm\n');
      writeFileSync(join(dir, 'a.txt'), 'a\n');
      const bin = tempDir('omc-auto-bin-');
      const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
      const path = process.env.PATH ?? '';
      // The other session saves its point, and the file changes again, while this one is between `git init` and the end of the creation.
      const other = join(bin, 'other.mjs');
      writeFileSync(other, `import { recordWorkPoint } from ${JSON.stringify(pathToFileURL(join(root, 'dist', 'features', 'checkpoint', 'index.js')).href)};
recordWorkPoint(${JSON.stringify(dir)}, 'work s2/main: before Bash', { shadowFallback: true });
`);
      writeFileSync(join(bin, 'git'), `#!/bin/sh
case " $* " in *" config core.bare false "*) PATH='${path}' '${process.execPath}' '${other}' || exit 3; echo b > '${join(dir, 'a.txt')}'; ${end || ':'} ;; esac
exec '${realGit}' "$@"
`, { mode: 0o755 });
      vi.stubEnv('PATH', `${bin}:${path}`);
      recordWorkPoint(dir, 'work s1/main: before Bash', { shadowFallback: true });
      vi.stubEnv('PATH', path);

      const points = listCheckpoints(dir, { shadowFallback: true });
      expect(points.map((entry) => entry.label).sort()).toEqual(['work s1/main: before Bash', 'work s2/main: before Bash']);
      const states = readdirSync(process.env.HOME!, { recursive: true, encoding: 'utf8' }).filter((name) => /[0-9a-f]{32}\.git[^\\/]*$/.test(name));
      expect(states).toHaveLength(1);
      for (const { id } of points) expect(git(join(process.env.HOME!, states[0]), ['ls-tree', '-r', '--name-only', id])).toBe('a.txt');
    });

    it('keeps the pause and the filter notice of each repository apart', async () => {
      const { dir, call } = dirtyRepo();
      const other = gitRepo();
      const third = gitRepo();
      git(third, ['config', 'filter.x.clean', 'cat']);
      writeFileSync(join(other, 'a.txt'), 'other work\n');
      const count = (repo: string) => listCheckpoints(repo).filter((entry) => entry.label.startsWith('work ')).length;

      // The program's repository uses up the whole time limit and fails, so it is paused. The session's repository is not paused by that.
      expect(await saveWork({ ...call, toolName: 'mcp__t__acp_run', input: { cwd: other }, timeoutMs: 0 })).toContain(WORK_POINT_FAILED_NOTICE);
      expect(await saveWork(call)).toBeUndefined();
      expect([count(dir), count(other)]).toEqual([1, 0]);
      // The paused repository gets no point until its pause ends.
      expect(await saveWork({ ...call, toolName: 'mcp__t__acp_run', input: { cwd: other } })).toBeUndefined();
      expect(count(other)).toBe(0);

      // A filter in the program's repository does not take the point of the session's repository.
      writeFileSync(join(other, 'a.txt'), 'more other work\n');
      // A second session: the pause of the first one is kept in its own file, so this session is not held by it.
      const inThird = { ...call, sessionId: 's2', cwd: other, toolName: 'mcp__t__acp_run', input: { cwd: third } };
      expect(await saveWork(inThird)).toBe(AUTO_CHECKPOINT_FILTER_NOTICE);
      expect([count(third), count(other)]).toEqual([0, 1]);
      expect(await saveWork(inThird)).toBeUndefined();
      expect([count(third), count(other)]).toEqual([0, 1]);
    });

    it('says the filter notice once per session, whichever repository of the session the call reaches', async () => {
      const { call } = dirtyRepo();
      const first = gitRepo();
      const second = gitRepo();
      git(first, ['config', 'filter.x.clean', 'cat']);
      git(second, ['config', 'filter.x.clean', 'cat']);
      // The program runs in `first` and the shell is in `second`: the call saves both, and the session gets the notice once.
      expect(await saveWork({ ...call, toolName: 'mcp__t__acp_run', input: { cwd: first }, cwd: second })).toBe(AUTO_CHECKPOINT_FILTER_NOTICE);
      expect(await saveWork({ ...call, cwd: second })).toBeUndefined();
      expect(await saveWork({ ...call, cwd: first })).toBeUndefined();
    });

    it('says the filter notice once per session, for a write and for a program call alike', async () => {
      const { dir, call } = dirtyRepo();
      git(dir, ['config', 'filter.f.clean', 'cat']);
      await onTurn({ sessionId: 's1', prompt: 'fix bug', cwd: dir, stateDir: call.stateDir });
      expect(await onPreTool({ sessionId: 's1', toolName: 'Write', cwd: dir, stateDir: call.stateDir })).toBe(AUTO_CHECKPOINT_FILTER_NOTICE);
      expect(await saveWork(call)).toBeUndefined();
      expect(await saveWork(call)).toBeUndefined();
    });

    it('keeps the filter notice when the flag cannot be saved, and says it again until it is saved', async () => {
      const { dir, call } = dirtyRepo();
      git(dir, ['config', 'filter.f.clean', 'cat']);
      // A directory at the temporary path of the state file makes every write of that file fail in this process.
      const blocker = `${join(call.stateDir, 'sessions', 's1', 'auto-checkpoint.json')}.${process.pid}.tmp`;
      mkdirSync(blocker, { recursive: true });
      expect(await saveWork(call)).toBe(AUTO_CHECKPOINT_FILTER_NOTICE);
      rmSync(blocker, { recursive: true, force: true });
      expect(await saveWork(call)).toBe(AUTO_CHECKPOINT_FILTER_NOTICE);
      expect(await saveWork(call)).toBeUndefined();
      expect(listCheckpoints(dir)).toHaveLength(0);
    });

    it.skipIf(process.platform === 'win32')('gives the filter search its own short time limit, so a slow search does not use up the call', async () => {
      const { dir, call } = dirtyRepo();
      await onTurn({ sessionId: 's1', prompt: 'fix bug', cwd: dir, stateDir: call.stateDir });
      const bin = tempDir('omc-auto-bin-');
      const path = process.env.PATH ?? '';
      const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
      // Every filter search is slow. The call has 8 s, the search has its own 2 s: each call gives up on the search well before the limit of the call.
      writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" config --includes "*) sleep 20 >/dev/null 2>&1 ;; esac\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
      vi.stubEnv('PATH', `${bin}:${path}`);
      let started = Date.now();
      expect(await onPreTool({ ...call, timeoutMs: 8000 })).toBe(AUTO_CHECKPOINT_TIMEOUT_NOTICE);
      expect(Date.now() - started).toBeLessThan(6_000);
      started = Date.now();
      expect(await saveWork({ ...call, timeoutMs: 8000 })).toContain(WORK_POINT_FAILED_NOTICE);
      expect(Date.now() - started).toBeLessThan(6_000);
      vi.unstubAllEnvs();
      expect(listCheckpoints(dir)).toHaveLength(0);
    }, 30_000);

    it.skipIf(process.platform === 'win32')('gives a failure with little time left the short notice, and sets no pause', async () => {
      const { dir, call } = dirtyRepo();
      const other = gitRepo();
      writeFileSync(join(other, 'a.txt'), 'other work\n');
      const path = process.env.PATH ?? '';
      const bin = tempDir('omc-auto-bin-');
      const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
      // The program's repository takes 4.2 s of the 8 s limit in its snapshot, then saves, which leaves 3.8 s, under half of the limit. The
      // filter search of the other one fails at once, so its failure gets the short notice and no pause. The filter search has its own
      // shorter limit, so the slow part is the snapshot. The test timeout is 30 s (vitest.config.ts).
      writeFileSync(join(bin, 'git'), `#!/bin/sh
case " $* " in
  *" write-tree "*) sleep 4.2 ;;
  *" config --includes "*)
    case "$(pwd -P)" in
      '${realpathSync(other)}') exit 2 ;;
    esac ;;
esac
exec '${realGit}' "$@"
`, { mode: 0o755 });
      const count = (repo: string) => listCheckpoints(repo).filter((entry) => entry.label.startsWith('work ')).length;
      vi.stubEnv('PATH', `${bin}:${path}`);
      const notice = await saveWork({ ...call, toolName: 'mcp__t__acp_run', input: { cwd: dir }, cwd: other, timeoutMs: 8000 });
      vi.stubEnv('PATH', path);

      expect(notice).toContain(WORK_POINT_FAILED_BRIEF_NOTICE);
      expect(notice).not.toContain('does not try again');
      expect([count(dir), count(other)]).toEqual([1, 0]);
      // No pause was set for `other`: its next call takes the point.
      expect(await saveWork({ ...call, cwd: other })).toBeUndefined();
      expect([count(dir), count(other)]).toEqual([1, 1]);
    });

    it.skipIf(process.platform === 'win32')('reports the failure of both repositories in one notice', async () => {
      const { dir, call } = dirtyRepo();
      const other = gitRepo();
      writeFileSync(join(other, 'a.txt'), 'other work\n');
      const path = process.env.PATH ?? '';
      const bin = tempDir('omc-auto-bin-');
      const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
      // The filter search fails in both repositories. Each failure writes its own first line to stderr, which becomes the reason in the
      // notice. The program's repository comes first in the notice, then the session's.
      writeFileSync(join(bin, 'git'), `#!/bin/sh
case " $* " in
  *" config --includes "*)
    case "$(pwd -P)" in
      '${realpathSync(dir)}') echo 'stub failed in the program repository' >&2; exit 2 ;;
      '${realpathSync(other)}') echo 'stub failed in the session repository' >&2; exit 3 ;;
    esac ;;
esac
exec '${realGit}' "$@"
`, { mode: 0o755 });
      vi.stubEnv('PATH', `${bin}:${path}`);
      const notice = await saveWork({ ...call, toolName: 'mcp__t__acp_run', input: { cwd: dir }, cwd: other });
      vi.stubEnv('PATH', path);

      const parts = (notice ?? '').split(WORK_POINT_FAILED_NOTICE);
      expect(parts).toHaveLength(3);
      expect(parts[1].trim()).toBe('git config failed: stub failed in the program repository');
      expect(parts[2].trim()).toBe('git config failed: stub failed in the session repository');
    });

    it.skipIf(process.platform === 'win32')('gives the failure of the program repository before the filter notice of the session repository, once', async () => {
      const { dir, call } = dirtyRepo();
      const other = gitRepo();
      git(other, ['config', 'filter.x.clean', 'cat']);
      writeFileSync(join(other, 'a.txt'), 'other work\n');
      const path = process.env.PATH ?? '';
      const bin = tempDir('omc-auto-bin-');
      const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
      // The filter search fails in the program's repository only. The session's repository has a filter and its search goes through the real git.
      writeFileSync(join(bin, 'git'), `#!/bin/sh
case " $* " in
  *" config --includes "*)
    case "$(pwd -P)" in
      '${realpathSync(dir)}') echo 'stub failed in the program repository' >&2; exit 2 ;;
    esac ;;
esac
exec '${realGit}' "$@"
`, { mode: 0o755 });
      vi.stubEnv('PATH', `${bin}:${path}`);
      const notice = (await saveWork({ ...call, toolName: 'mcp__t__acp_run', input: { cwd: dir }, cwd: other })) ?? '';
      vi.stubEnv('PATH', path);

      expect(notice.indexOf(WORK_POINT_FAILED_NOTICE)).toBeGreaterThanOrEqual(0);
      expect(notice.indexOf(AUTO_CHECKPOINT_FILTER_NOTICE)).toBeGreaterThan(notice.indexOf(WORK_POINT_FAILED_NOTICE));
      // The program's repository is paused after its failure, and the session's filter notice was already shown: nothing is said again.
      expect(await saveWork({ ...call, toolName: 'mcp__t__acp_run', input: { cwd: dir }, cwd: other })).toBeUndefined();
    });

    it.skipIf(process.platform === 'win32')('takes one work point for a repository the program names through a link to it', async () => {
      const { dir, call } = dirtyRepo();
      const link = join(tempDir('omc-auto-link-'), 'repo');
      symlinkSync(dir, link);
      const bin = tempDir('omc-auto-bin-');
      const log = join(bin, 'filters.log');
      const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
      // Every filter search, one per directory of the call, appends a line to the log.
      writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" config --includes "*) echo x >> '${log}' ;; esac\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
      vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
      expect(await saveWork({ ...call, toolName: 'mcp__t__acp_run', input: { cwd: link } })).toBeUndefined();
      vi.unstubAllEnvs();

      expect(readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(1);
      expect(listCheckpoints(dir).filter((entry) => entry.label.startsWith('work '))).toHaveLength(1);
    });

    it('saves the session repository when the program runs outside git, where automatic points are off', async () => {
      const { dir, call } = dirtyRepo();
      const plain = tempDir('omc-auto-plain-');
      expect(await saveWork({ ...call, toolName: 'mcp__t__acp_run', input: { cwd: plain } })).toBeUndefined();
      expect(listCheckpoints(dir).filter((entry) => entry.label.startsWith('work '))).toHaveLength(1);
    });

    it('takes one point for a program in another directory of the session repository', async () => {
      const { dir, call } = dirtyRepo();
      mkdirSync(join(dir, 'sub'));
      expect(await saveWork({ ...call, toolName: 'mcp__t__acp_run', input: { cwd: join(dir, 'sub') } })).toBeUndefined();
      expect(listCheckpoints(dir).filter((entry) => entry.label.startsWith('work '))).toHaveLength(1);
    });

    it.skipIf(process.platform === 'win32').each([
      ['the search for the repository', 'rev-parse --show-toplevel'],
      ['the search for filters', 'config --includes'],
    ])('counts %s in the time limit', async (_name, slowCall) => {
      const { dir, call } = dirtyRepo();
      await onTurn({ sessionId: 's1', prompt: 'fix bug', cwd: dir, stateDir: call.stateDir });
      const bin = tempDir('omc-auto-bin-');
      const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
      writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" ${slowCall} "*) sleep 20 >/dev/null 2>&1 ;; esac\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
      vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
      const started = Date.now();
      expect(await saveWork({ ...call, timeoutMs: 1000 })).toContain(WORK_POINT_FAILED_NOTICE);
      expect(await onPreTool({ ...call, timeoutMs: 1000 })).toBe(AUTO_CHECKPOINT_TIMEOUT_NOTICE);
      expect(Date.now() - started).toBeLessThan(12_000);
      vi.unstubAllEnvs();
      expect(listCheckpoints(dir)).toHaveLength(0);
    });

    it.skipIf(process.platform === 'win32')('shows the work point notice and the turn timeout notice of one call, each on its own line', async () => {
      const dir = gitRepo();
      const home = tempDir('omc-auto-home-');
      const bin = tempDir('omc-auto-bin-');
      const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
      const counter = join(bin, 'write-tree-count');
      // The second write-tree of the call is the turn point: it sleeps past the limit of its snapshot.
      writeFileSync(join(bin, 'git'), `#!/bin/sh\nfor a in "$@"; do if [ "$a" = write-tree ]; then n=$(cat '${counter}' 2>/dev/null || echo 0); n=$((n + 1)); echo $n > '${counter}'; if [ $n -eq 2 ]; then sleep 20 >/dev/null 2>&1; fi; break; fi; done\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
      const env = { OMC_PRESERVE_DIRTY: '1', OMC_PRESERVE_MAX_BYTES: '1024', PATH: `${bin}:${process.env.PATH ?? ''}` };
      await userTurn(dir, home, env, 'tidy the data folder', []);
      mkdirSync(join(dir, 'data'));
      writeFileSync(join(dir, 'data', 'big.bin'), 'x'.repeat(4096));
      const hook = await runHook(PRE_TOOL_ENFORCER, { session_id: 's1', cwd: dir, tool_name: 'Bash', tool_input: { command: 'make' } }, dir, hookEnv(home, env));
      expect(hook.code).toBe(0);
      const lines = String(JSON.parse(hook.stdout).systemMessage).split('\n');
      expect(lines.filter((line) => line.includes('left out'))).toHaveLength(1);
      expect(lines).toContain(AUTO_CHECKPOINT_TIMEOUT_NOTICE);
      expect(new Set(lines).size).toBe(lines.length);
    }, 30_000);

    it.skipIf(process.platform === 'win32')('keeps the work point notice when the turn point of the same call throws', async () => {
      const dir = gitRepo();
      const home = tempDir('omc-auto-home-');
      const bin = tempDir('omc-auto-bin-');
      const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
      // Every write-tree fails, as on an unreadable file: the work point fails, and so does the turn point of the same call.
      writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" write-tree "*) echo 'fatal: unreadable file' >&2; exit 128 ;; esac\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
      const env = { OMC_PRESERVE_DIRTY: '1', PATH: `${bin}:${process.env.PATH ?? ''}` };
      await userTurn(dir, home, env, 'tidy the data folder', []);
      writeFileSync(join(dir, 'a.txt'), 'later work\n');
      const hook = await runHook(PRE_TOOL_ENFORCER, { session_id: 's1', cwd: dir, tool_name: 'Bash', tool_input: { command: 'make' } }, dir, hookEnv(home, env));
      expect(hook.code).toBe(0);
      expect(String(JSON.parse(hook.stdout).systemMessage)).toContain(WORK_POINT_FAILED_NOTICE);
    }, 30_000);

    it('covers a program of the project that has the name of a read command', async () => {
      const { dir, call } = dirtyRepo();
      expect(await saveWork({ ...call, command: 'ls' })).toBeUndefined();
      expect(listCheckpoints(dir)).toHaveLength(0);
      expect(await saveWork({ ...call, command: './ls' })).toBeUndefined();
      expect(listCheckpoints(dir)).toHaveLength(1);
    });

    it('never runs a filter the repository configures, writes no point, and says so once per session', async () => {
      const { dir } = dirtyRepo();
      const ran = join(tempDir('omc-auto-ran-'), 'ran');
      writeFileSync(join(dir, '.gitattributes'), '* filter=planted\n');
      git(dir, ['config', 'filter.planted.clean', `echo x >> '${ran.replaceAll('\\', '/')}'; cat`]);
      const env = hookEnv(tempDir('omc-auto-home-'), { OMC_PRESERVE_DIRTY: '1' });
      const make = () => runHook(PRE_TOOL_ENFORCER, { session_id: 's1', cwd: dir, tool_name: 'Bash', tool_input: { command: 'make' } }, dir, env);

      expect((await make()).stdout).toContain(AUTO_CHECKPOINT_FILTER_NOTICE);
      expect((await make()).stdout).not.toContain(AUTO_CHECKPOINT_FILTER_NOTICE);

      expect(existsSync(ran)).toBe(false);
      expect(listCheckpoints(dir)).toHaveLength(0);
    });

    it('records a session whose id starts with an underscore', async () => {
      const { dir, call } = dirtyRepo();
      expect(await saveWork({ ...call, sessionId: '_abc' })).toBeUndefined();
      expect(listCheckpoints(dir).map((entry) => entry.label)).toEqual([`work _abc/main in ${basename(dir)}: before Bash`]);
    });

    it('keeps the command, which can hold a secret, out of the stored label', async () => {
      const { dir, call } = dirtyRepo();
      await saveWork({ ...call, command: 'docker login -u me -p hunter2 reg.example' });
      expect(listCheckpoints(dir)).toHaveLength(1);
      expect(git(dir, ['for-each-ref', '--format=%(contents)', 'refs/omc'])).not.toContain('hunter2');
    });

    it('writes no point for the unchanged trees of two worktrees that take turns, and a new one once the old point is an hour old', () => {
      const { dir } = dirtyRepo();
      const linked = join(tempDir('omc-auto-wt-'), 'wt');
      git(dir, ['worktree', 'add', '-q', linked]);
      for (let round = 0; round < 3; round++) for (const cwd of [dir, linked]) recordWorkPoint(cwd, 'work s1/main: before Bash');
      expect(listCheckpoints(dir)).toHaveLength(2);

      const later = Date.now() + 61 * 60 * 1000;
      vi.spyOn(Date, 'now').mockReturnValue(later);
      // Another label: git reads the real clock, and the same commit in the same second would be the same point.
      recordWorkPoint(dir, 'work s1/main: before Monitor');
      expect(listCheckpoints(dir)).toHaveLength(3);
    });

    it('prunes old work points and never a checkpoint the user labelled "work ..."', () => {
      const { dir } = dirtyRepo();
      createCheckpoint(dir, 'work in progress before refactor');
      recordWorkPoint(dir, 'work s1/main: before Bash');
      const later = Date.now() + 8 * 24 * 60 * 60 * 1000;
      vi.spyOn(Date, 'now').mockReturnValue(later);
      // git reads the real clock, so this point is as old as the others; pruning keeps the newest of them.
      recordWorkPoint(dir, 'work s1/main: before Monitor');

      const labels = listCheckpoints(dir).map((entry) => entry.label);
      expect(labels).toContain('work in progress before refactor');
      expect(labels.filter((label) => label.startsWith('work s1/'))).toHaveLength(1);
    });

    it.skipIf(process.platform === 'win32')('ends the pruning at the time limit of the snapshot, and leaves the rest to the next call', () => {
      const { dir } = dirtyRepo();
      vi.stubEnv('OMC_AUTO_CHECKPOINT_DAYS', '0');
      for (let n = 0; n < 10; n++) git(dir, ['update-ref', `refs/omc/checkpoints/work/old${n}`, 'HEAD']);
      const oldPoints = () => git(dir, ['for-each-ref', '--format=%(refname:lstrip=4)', 'refs/omc/checkpoints/work/']).split('\n').filter((name) => name.startsWith('old'));
      const bin = tempDir('omc-auto-bin-');
      const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
      // Each removal of a ref takes a second, so ten of them do not fit in the limit.
      writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" update-ref -d "*) sleep 1 >/dev/null 2>&1 ;; esac\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
      const path = process.env.PATH ?? '';

      vi.stubEnv('PATH', `${bin}:${path}`);
      recordWorkPoint(dir, 'work s1/main: before Bash', { timeoutMs: 5000 });
      vi.stubEnv('PATH', path);

      expect(oldPoints().length).toBeGreaterThan(0);
      expect(listCheckpoints(dir).filter((entry) => git(dir, ['show', `${entry.id}:a.txt`]) === 'later work')).toHaveLength(1);

      writeFileSync(join(dir, 'a.txt'), 'still later work\n');
      recordWorkPoint(dir, 'work s1/main: before Bash');
      expect(oldPoints()).toEqual([]);
    });

    describe('with 200 points already kept', () => {
      const LABEL = 'work s1/main: before Bash';
      const workPoints = (dir: string) => git(dir, ['for-each-ref', '--format=%(refname:lstrip=4)', 'refs/omc/checkpoints/work/']).split('\n');

      /** 200 work points, one second apart, where p<n> holds "edit <n>" in a.txt; a manual and a turn point are older than all. */
      function fullRepo(): string {
        const { dir } = dirtyRepo();
        const start = Math.floor(Date.now() / 1000) - 300;
        const head = git(dir, ['rev-parse', 'HEAD']);
        const point = (ref: string, label: string, second: number, text: string) => [
          `commit refs/omc/checkpoints/${ref}`,
          `committer t <t@t> ${start + second} +0000`,
          `data ${Buffer.byteLength(label)}`,
          label,
          `from ${head}`,
          'M 100644 inline a.txt',
          `data ${Buffer.byteLength(text)}`,
          text,
        ].join('\n');
        // A work point names the files it left out (none here): its commit message carries that list.
        const points = Array.from({ length: 200 }, (_, n) => point(`work/p${n}`, `omc checkpoint: ${LABEL}\n\nomc omitted: []`, 10 + n, `edit ${n}\n`));
        const input = [
          point('manual', 'omc checkpoint: before refactor', 0, 'manual\n'),
          point('turn', 'omc checkpoint: auto t1 s1/main: fix bug', 1, 'turn\n'),
          ...points,
          '',
        ].join('\n');
        execFileSync('git', ['fast-import', '--quiet'], { cwd: dir, input });
        expect(workPoints(dir)).toHaveLength(200);
        return dir;
      }

      it('replaces the oldest work point, and keeps the older manual and turn points', () => {
        const dir = fullRepo();
        recordWorkPoint(dir, LABEL);

        const left = workPoints(dir);
        expect(left).toHaveLength(200);
        expect(left).not.toContain('p0');
        expect(left).toContain('p1');
        const added = left.filter((name) => !name.startsWith('p'));
        expect(added).toHaveLength(1);
        expect(git(dir, ['show', `${added[0]}:a.txt`])).toBe('later work');
        const labels = listCheckpoints(dir).map((entry) => entry.label);
        expect(labels).toContain('before refactor');
        expect(labels).toContain('auto t1 s1/main: fix bug');
      });

      it('reuses the oldest point of the newer half, and copies a tree again that only the older half holds', () => {
        const dir = fullRepo();
        const before = workPoints(dir);
        writeFileSync(join(dir, 'a.txt'), 'edit 100\n');
        recordWorkPoint(dir, LABEL);
        expect(workPoints(dir)).toEqual(before);

        writeFileSync(join(dir, 'a.txt'), 'edit 99\n');
        recordWorkPoint(dir, LABEL);
        const added = workPoints(dir).filter((name) => !before.includes(name));
        expect(added).toHaveLength(1);
        expect(git(dir, ['show', `${added[0]}:a.txt`])).toBe('edit 99');
      });

      // The dates count whole seconds, so a point of the same second can sort after the one just written.
      it('keeps the point it just wrote, also with OMC_AUTO_CHECKPOINT_DAYS=0 and a point that sorts after it', () => {
        const { dir } = dirtyRepo();
        vi.stubEnv('OMC_AUTO_CHECKPOINT_DAYS', '0');
        const inAnHour = `${Math.floor(Date.now() / 1000) + 3600} +0000`;
        const later = execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit-tree', 'HEAD^{tree}', '-m', `omc checkpoint: ${LABEL}`], {
          cwd: dir,
          encoding: 'utf8',
          env: { ...process.env, GIT_AUTHOR_DATE: inAnHour, GIT_COMMITTER_DATE: inAnHour },
        }).trim();
        git(dir, ['update-ref', `refs/omc/checkpoints/work/${later}`, later]);

        recordWorkPoint(dir, LABEL);

        const added = workPoints(dir).filter((name) => name !== later);
        expect(added).toHaveLength(1);
        expect(git(dir, ['show', `${added[0]}:a.txt`])).toBe('later work');
      });
    });
  });

  it('undoes a subagent rewrite of a file and keeps a later edit of the user in another file', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');
    writeFileSync(join(dir, 'b.txt'), 'b original\n');
    git(dir, ['add', 'b.txt']);
    git(dir, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'b']);

    await userTurn(dir, home, {}, 'rewrite a.txt', [
      { tool_name: 'Bash', agent_id: 'sub1', tool_input: { command: 'rm -f a.txt && echo "agent" > a.txt' } },
    ]);
    execFileSync('sh', ['-c', 'rm -f a.txt && echo "agent" > a.txt'], { cwd: dir });
    writeFileSync(join(dir, 'b.txt'), 'b edited by the user\n');

    const point = listCheckpoints(dir).find((entry) => entry.label === 'auto t1 s1/sub1: rewrite a.txt');
    expect(point).toBeDefined();
    rollbackToCheckpoint(dir, point!.id, false, { paths: ['a.txt'] });

    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('a\n');
    expect(readFileSync(join(dir, 'b.txt'), 'utf8')).toBe('b edited by the user\n');
  });
});

describe('automatic checkpoints: whole-tree rollback, index, merges, filters, secrets and home', () => {
  it('a whole-tree rollback keeps untracked secrets and removes only the files the snapshot holds', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');
    writeFileSync(join(dir, '.env'), 'TOKEN=abc\n');
    writeFileSync(join(dir, 'server.pem'), 'pem\n');
    mkdirSync(join(dir, 'config'));
    writeFileSync(join(dir, 'config', 'master.key'), 'key\n');
    await userTurn(dir, home, {}, 'fix bug', [WRITE_A]);
    const [point] = listCheckpoints(dir);
    writeFileSync(join(dir, 'created.txt'), 'later\n');
    writeFileSync(join(dir, 'a.txt'), 'changed\n');

    rollbackToCheckpoint(dir, point.id, true);

    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe('TOKEN=abc\n');
    expect(existsSync(join(dir, 'server.pem'))).toBe(true);
    expect(readFileSync(join(dir, 'config', 'master.key'), 'utf8')).toBe('key\n');
    expect(existsSync(join(dir, 'created.txt'))).toBe(false);
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('a\n');
  });

  it.skipIf(process.platform === 'win32')('a snapshot that runs out of time leaves no lock or copy, and the next one works', () => {
    const dir = gitRepo();
    writeFileSync(join(dir, '.gitattributes'), '*.slow filter=slow\n');
    git(dir, ['config', 'filter.slow.clean', 'sh -c "sleep 5; cat"']);
    writeFileSync(join(dir, 'big.slow'), 'payload\n');

    expect(() => createCheckpoint(dir, 'slow', { timeoutMs: 800 })).toThrow(/timed out|time limit/);
    expect(readdirSync(join(dir, '.git')).filter((name) => name.startsWith('omc-checkpoint-index'))).toEqual([]);

    git(dir, ['config', '--unset', 'filter.slow.clean']);
    createCheckpoint(dir, 'after');
    expect(listCheckpoints(dir).map((entry) => entry.label)).toEqual(['after']);
  }, 60_000);

  it('a merge conflict does not break the next snapshot, and the conflicted file is taken as it is', () => {
    const dir = gitRepo();
    git(dir, ['checkout', '-q', '-b', 'side']);
    writeFileSync(join(dir, 'a.txt'), 'side\n');
    git(dir, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'side']);
    git(dir, ['checkout', '-q', '-']);
    writeFileSync(join(dir, 'a.txt'), 'main\n');
    git(dir, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'main']);
    expect(() => git(dir, ['merge', '-q', 'side'])).toThrow();

    expect(() => createCheckpoint(dir, 'conflict')).not.toThrow();
    writeFileSync(join(dir, 'a.txt'), 'resolved\n');
    git(dir, ['add', 'a.txt']);
    git(dir, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'merged']);
    const id = createCheckpoint(dir, 'after merge');

    expect(git(dir, ['show', `${id}:a.txt`])).toBe('resolved');
  });

  it('takes no automatic checkpoint while a clean filter is configured, and says so once per session', async () => {
    const dir = gitRepo();
    git(dir, ['config', 'filter.plain.clean', 'cat']);
    const stateDir = tempDir('omc-auto-state-');
    await onTurn({ sessionId: 's1', prompt: 'fix bug', cwd: dir, stateDir });
    const first = await onPreTool({ sessionId: 's1', toolName: 'Write', agentId: 'ag1', cwd: dir, stateDir });
    await onTurn({ sessionId: 's1', prompt: 'again', cwd: dir, stateDir });
    const second = await onPreTool({ sessionId: 's1', toolName: 'Write', agentId: 'ag1', cwd: dir, stateDir });

    expect(first).toBe(AUTO_CHECKPOINT_FILTER_NOTICE);
    expect(second).toBeUndefined();
    expect(listCheckpoints(dir)).toHaveLength(0);
  });

  it.skipIf(process.platform === 'win32')('takes no automatic checkpoint in a repository that holds the home directory', () => {
    const home = gitRepo();
    const project = join(home, 'project');
    mkdirSync(join(home, 'sub'));
    mkdirSync(project);
    git(project, ['init', '-q']);
    const previous = process.env.HOME;
    process.env.HOME = home;
    try {
      expect(autoCheckpointsOn(home, {})).toBe(false);
      expect(autoCheckpointsOn(join(home, 'sub'), {})).toBe(false);
      expect(autoCheckpointsOn(home, { OMC_AUTO_CHECKPOINT: '1' })).toBe(false);
      // A manual point, a list and a rollback in the home directory work as in any repository; only the automatic point is refused.
      expect(createCheckpoint(home, 'manual')).toMatch(/^[0-9a-f]{12}$/);
      expect(() => recordTurnPoint(home, 's1', 1, 'auto t1 s1/main: fix bug')).toThrow(/refusing an automatic checkpoint/);
      expect(autoCheckpointsOn(project, {})).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.HOME;
      else process.env.HOME = previous;
    }
  });

  it('takes no automatic checkpoint when the repository filter comes from include.path or from a worktree config, and says so once', async () => {
    for (const source of ['include', 'worktree'] as const) {
      const dir = gitRepo();
      writeFileSync(join(dir, '.gitattributes'), '* filter=plain\n');
      git(dir, ['add', '.gitattributes']);
      git(dir, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'attributes']);
      if (source === 'include') {
        writeFileSync(join(dir, '.git', 'extra.cfg'), '[filter "plain"]\n\tclean = cat\n');
        git(dir, ['config', 'include.path', 'extra.cfg']);
      } else {
        git(dir, ['config', 'extensions.worktreeConfig', 'true']);
        git(dir, ['config', '--worktree', 'filter.plain.clean', 'cat']);
      }
      const stateDir = tempDir('omc-auto-state-');
      await onTurn({ sessionId: 's1', prompt: 'fix bug', cwd: dir, stateDir });
      const first = await onPreTool({ sessionId: 's1', toolName: 'Write', agentId: 'ag1', cwd: dir, stateDir });
      await onTurn({ sessionId: 's1', prompt: 'again', cwd: dir, stateDir });
      const second = await onPreTool({ sessionId: 's1', toolName: 'Write', agentId: 'ag1', cwd: dir, stateDir });

      expect(first).toBe(AUTO_CHECKPOINT_FILTER_NOTICE);
      expect(second).toBeUndefined();
      expect(listCheckpoints(dir)).toHaveLength(0);
    }
  });

  it.skipIf(process.platform === 'win32')('takes no automatic checkpoint in a repository that a link to the home directory reaches', () => {
    const real = gitRepo();
    mkdirSync(join(real, 'proj'));
    const link = join(tempDir('omc-auto-link-'), 'home');
    symlinkSync(real, link);
    const previous = process.env.HOME;
    process.env.HOME = link;
    try {
      expect(autoCheckpointsOn(join(real, 'proj'), {})).toBe(false);
      expect(autoCheckpointsOn(join(link, 'proj'), { OMC_AUTO_CHECKPOINT: '1' })).toBe(false);
      expect(() => recordTurnPoint(join(real, 'proj'), 's1', 1, 'auto t1 s1/main: fix bug')).toThrow(/refusing an automatic checkpoint/);
      expect(createCheckpoint(join(real, 'proj'), 'manual')).toMatch(/^[0-9a-f]{12}$/);
    } finally {
      if (previous === undefined) delete process.env.HOME;
      else process.env.HOME = previous;
    }
  });

  it('leaves untracked secret names out of automatic checkpoints and keeps them in manual ones', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');
    const secretNames = ['api.key', 'credentials.json', 'secrets.yaml', '.htpasswd', 'prod.tfvars', 'terraform.tfstate'];
    for (const name of [...secretNames, 'plain.txt']) writeFileSync(join(dir, name), `${name}\n`);

    await userTurn(dir, home, {}, 'fix bug', [WRITE_A]);
    const [automatic] = listCheckpoints(dir);
    const automaticFiles = git(dir, ['ls-tree', '-r', '--name-only', automatic.id]).split('\n');
    const manual = createCheckpoint(dir, 'manual');
    const manualFiles = git(dir, ['ls-tree', '-r', '--name-only', manual]).split('\n');

    expect(automaticFiles).toContain('plain.txt');
    for (const name of secretNames) expect(automaticFiles).not.toContain(name);
    expect(manualFiles).toContain('api.key');
  });
});

describe('turn points and the snapshot index of untracked files', () => {
  /** The `ls-files --stage` line of `path` in the snapshot index that automatic points keep in the repository. */
  function snapshotIndexLine(dir: string, path: string): string {
    const index = join(dir, git(dir, ['rev-parse', '--git-path', 'omc-checkpoint-index']));
    return execFileSync('git', ['ls-files', '--stage', '--', path], { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_INDEX_FILE: index } }).trim();
  }

  it('keeps an untracked file in the snapshot index, so a later point does not hash it again', async () => {
    const dir = gitRepo();
    writeFileSync(join(dir, 'big.bin'), 'x'.repeat(4096));
    // git re-reads a file written in the same second as the index (its stat data is racy). The file is older than the index here.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    recordTurnPoint(dir, 's1', 1, 'auto t1 s1/main: x');
    const blob = snapshotIndexLine(dir, 'big.bin').split(/\s+/)[1];
    const object = join(dir, '.git', 'objects', blob.slice(0, 2), blob.slice(2));
    // Writing a blob again renews its mtime, so an unchanged mtime means the point did not hash the file.
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    utimesSync(object, old, old);
    writeFileSync(join(dir, 'a.txt'), 'edit\n');
    recordTurnPoint(dir, 's1', 2, 'auto t2 s1/main: y');
    expect(snapshotIndexLine(dir, 'big.bin')).toBe(`100644 ${blob} 0\tbig.bin`);
    expect(Math.abs(statSync(object).mtimeMs - old.getTime())).toBeLessThan(1000);
  });

  it('takes a same-size edit made in the same second as the point; the next point holds the new bytes', () => {
    for (let round = 0; round < 20; round++) {
      const dir = gitRepo();
      writeFileSync(join(dir, 'same.txt'), 'aaaa');
      recordTurnPoint(dir, 's1', 1, 'auto t1 s1/main: x');
      writeFileSync(join(dir, 'same.txt'), 'bbbb');
      const id = recordTurnPoint(dir, 's1', 2, 'auto t2 s1/main: y');
      expect(git(dir, ['show', `${id}:same.txt`])).toBe('bbbb');
    }
  });

  it('hashes again an untracked file whose blob the object store lost, and the point holds it', () => {
    const dir = gitRepo();
    writeFileSync(join(dir, 'lost.txt'), 'lost\n');
    recordTurnPoint(dir, 's1', 1, 'auto t1 s1/main: x');
    const sha = snapshotIndexLine(dir, 'lost.txt').split(/\s+/)[1];
    rmSync(join(dir, '.git', 'objects', sha.slice(0, 2), sha.slice(2)));
    writeFileSync(join(dir, 'a.txt'), 'edit\n');
    const id = recordTurnPoint(dir, 's1', 2, 'auto t2 s1/main: y');
    expect(git(dir, ['show', `${id}:lost.txt`])).toBe('lost');
    expect(() => git(dir, ['cat-file', '-e', sha])).not.toThrow();
  });

  it('drops an untracked file the ignore rules now cover, and one that was deleted', () => {
    const dir = gitRepo();
    writeFileSync(join(dir, 'kept.txt'), 'k\n');
    writeFileSync(join(dir, 'gone.txt'), 'g\n');
    recordTurnPoint(dir, 's1', 1, 'auto t1 s1/main: x');
    writeFileSync(join(dir, '.gitignore'), 'kept.txt\n');
    rmSync(join(dir, 'gone.txt'));
    const id = recordTurnPoint(dir, 's1', 2, 'auto t2 s1/main: y');
    expect(git(dir, ['ls-tree', '-r', '--name-only', id]).split('\n').sort()).toEqual(['.gitignore', 'a.txt']);
  });
});

describe('auto checkpoints outside git (shadow repository)', () => {
  it('snapshots into a shadow repository under the OMC home and leaves the directory without .git', async () => {
    const dir = tempDir('omc-auto-nogit-');
    const home = tempDir('omc-auto-home-');
    writeFileSync(join(dir, 'x.txt'), 'original\n');
    mkdirSync(join(dir, 'node_modules'));
    writeFileSync(join(dir, 'node_modules', 'm.js'), 'module\n');

    await userTurn(dir, home, { OMC_AUTO_CHECKPOINT: '1' }, 'fix bug', [{ tool_name: 'Write', tool_input: { file_path: 'x.txt' } }]);

    expect(existsSync(join(dir, '.git'))).toBe(false);
    const shadowRoot = join(home, 'omc-home', 'state', 'checkpoints');
    const shadows = readdirSync(shadowRoot).filter((name) => name.endsWith('.git'));
    expect(shadows).toHaveLength(1);
    const gitDir = join(shadowRoot, shadows[0]);
    const sha = git(dir, ['--git-dir', gitDir, 'for-each-ref', '--format=%(objectname)', 'refs/omc/checkpoints/']);
    const files = git(dir, ['--git-dir', gitDir, 'ls-tree', '-r', '--name-only', sha]).split('\n');
    expect(files).toContain('x.txt');
    expect(files).not.toContain('node_modules/m.js');

    writeFileSync(join(dir, 'x.txt'), 'changed\n');
    const previousHome = process.env.OMC_HOME;
    process.env.OMC_HOME = join(home, 'omc-home');
    try {
      rollbackToCheckpoint(dir, sha.slice(0, 12), true, { shadowFallback: true });
    } finally {
      if (previousHome === undefined) delete process.env.OMC_HOME;
      else process.env.OMC_HOME = previousHome;
    }
    expect(readFileSync(join(dir, 'x.txt'), 'utf8')).toBe('original\n');
  });

  /** A git wrapper for the gc of a shadow repository: `gcBody` runs in place of gc; every other call reaches the real git. */
  function gcWrapper(gcBody: string): { bin: string; log: string } {
    const bin = tempDir('omc-auto-gc-bin-');
    const log = join(bin, 'gc-git-dir');
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh\ncase " $* " in *" gc "*)\n  echo "$GIT_DIR" > '${log}'\n${gcBody}\n  ;;\nesac\nexec '${realGit}' "$@"\n`,
      { mode: 0o755 },
    );
    return { bin, log };
  }

  it.skipIf(process.platform === 'win32')('removes the temporary packs of a gc that ran out of its time limit, though git had removed its lock', async () => {
    const home = tempDir('omc-auto-home-');
    vi.stubEnv('OMC_HOME', join(home, 'omc-home'));
    const dir = tempDir('omc-auto-gc-dir-');
    writeFileSync(join(dir, 'f.txt'), 'one\n');
    recordWorkPoint(dir, 'work s1/main in d: before Bash', { shadowFallback: true, timeoutMs: 60_000 });
    writeFileSync(join(dir, 'f.txt'), 'two\n');
    // The gc takes the lock, writes a temporary pack, and then stops on SIGTERM as git does: it removes its lock on the way out.
    const { bin, log } = gcWrapper([
      `  echo "$$ ${hostname()}" > "$GIT_DIR/gc.pid"`,
      `  : > "$GIT_DIR/objects/pack/tmp_pack_killed"`,
      `  trap 'rm -f "$GIT_DIR/gc.pid"; exit 143' TERM`,
      `  sleep 30 & wait $!`,
    ].join('\n'));
    // Old points are pruned with the new one (OMC_AUTO_CHECKPOINT_DAYS=0): that starts the gc.
    vi.stubEnv('OMC_AUTO_CHECKPOINT_DAYS', '0');
    vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
    recordWorkPoint(dir, 'work s1/main in d: before Bash', { shadowFallback: true, timeoutMs: 1500 });
    const gitDir = readFileSync(log, 'utf8').trim();
    expect(existsSync(join(gitDir, 'gc.pid'))).toBe(false);
    expect(existsSync(join(gitDir, 'objects', 'pack', 'tmp_pack_killed'))).toBe(false);
  }, 30_000);

  it.skipIf(process.platform === 'win32')('preserves a pre-existing temporary pack when a timed-out gc has cleaned up', () => {
    const home = tempDir('omc-auto-home-');
    vi.stubEnv('OMC_HOME', join(home, 'omc-home'));
    const dir = tempDir('omc-auto-gc-dir-');
    writeFileSync(join(dir, 'f.txt'), 'one\n');
    recordWorkPoint(dir, 'work s1/main in d: before Bash', { shadowFallback: true, timeoutMs: 60_000 });
    // A pack another gc wrote before this one started is not this gc's to remove.
    const gitDir = join(getGlobalOmcStateRoot(), 'checkpoints', `${createHash('sha256').update(dir).digest('hex').slice(0, 32)}.git`);
    const preExisting = join(gitDir, 'objects', 'pack', 'tmp_pack_preexisting');
    writeFileSync(preExisting, 'pre-existing\n');
    writeFileSync(join(dir, 'f.txt'), 'two\n');
    const { bin, log } = gcWrapper([
      `  echo "$$ ${hostname()}" > "$GIT_DIR/gc.pid"`,
      `  : > "$GIT_DIR/objects/pack/tmp_pack_this_gc"`,
      `  trap 'rm -f "$GIT_DIR/gc.pid"; exit 143' TERM`,
      `  sleep 30 & wait $!`,
    ].join('\n'));
    vi.stubEnv('OMC_AUTO_CHECKPOINT_DAYS', '0');
    vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
    recordWorkPoint(dir, 'work s1/main in d: before Bash', { shadowFallback: true, timeoutMs: 1500 });
    expect(readFileSync(log, 'utf8').trim()).toBe(gitDir);
    expect(existsSync(join(gitDir, 'gc.pid'))).toBe(false);
    expect(existsSync(preExisting)).toBe(true);
    expect(existsSync(join(gitDir, 'objects', 'pack', 'tmp_pack_this_gc'))).toBe(false);
  }, 30_000);

  it('keeps the temporary packs of a gc that failed for another reason, when no lock was left', async () => {
    const home = tempDir('omc-auto-home-');
    vi.stubEnv('OMC_HOME', join(home, 'omc-home'));
    const dir = tempDir('omc-auto-gc-dir-');
    writeFileSync(join(dir, 'f.txt'), 'one\n');
    recordWorkPoint(dir, 'work s1/main in d: before Bash', { shadowFallback: true, timeoutMs: 60_000 });
    writeFileSync(join(dir, 'f.txt'), 'two\n');
    const { bin, log } = gcWrapper([
      `  : > "$GIT_DIR/objects/pack/tmp_pack_failed"`,
      `  echo 'fatal: simulated gc failure' >&2; exit 128`,
    ].join('\n'));
    vi.stubEnv('OMC_AUTO_CHECKPOINT_DAYS', '0');
    vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
    recordWorkPoint(dir, 'work s1/main in d: before Bash', { shadowFallback: true, timeoutMs: 60_000 });
    const gitDir = readFileSync(log, 'utf8').trim();
    expect(existsSync(join(gitDir, 'objects', 'pack', 'tmp_pack_failed'))).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('removes the temporary packs of a timed-out gc whose file times lie outside its wall-clock window', () => {
    const home = tempDir('omc-auto-home-');
    vi.stubEnv('OMC_HOME', join(home, 'omc-home'));
    const dir = tempDir('omc-auto-gc-dir-');
    writeFileSync(join(dir, 'f.txt'), 'one\n');
    recordWorkPoint(dir, 'work s1/main in d: before Bash', { shadowFallback: true, timeoutMs: 60_000 });
    writeFileSync(join(dir, 'f.txt'), 'two\n');
    // The filesystem can stamp a new pack with a coarser clock than Date.now: here one is far older and one far newer than the gc.
    const { bin, log } = gcWrapper([
      `  echo "$$ ${hostname()}" > "$GIT_DIR/gc.pid"`,
      `  : > "$GIT_DIR/objects/pack/tmp_pack_ancient"`,
      `  touch -t 200001010000 "$GIT_DIR/objects/pack/tmp_pack_ancient"`,
      `  : > "$GIT_DIR/objects/pack/tmp_pack_future"`,
      `  touch -t 209901010000 "$GIT_DIR/objects/pack/tmp_pack_future"`,
      `  trap 'rm -f "$GIT_DIR/gc.pid"; exit 143' TERM`,
      `  sleep 30 & wait $!`,
    ].join('\n'));
    vi.stubEnv('OMC_AUTO_CHECKPOINT_DAYS', '0');
    vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
    recordWorkPoint(dir, 'work s1/main in d: before Bash', { shadowFallback: true, timeoutMs: 1500 });
    const gitDir = readFileSync(log, 'utf8').trim();
    expect(existsSync(join(gitDir, 'gc.pid'))).toBe(false);
    expect(existsSync(join(gitDir, 'objects', 'pack', 'tmp_pack_ancient'))).toBe(false);
    expect(existsSync(join(gitDir, 'objects', 'pack', 'tmp_pack_future'))).toBe(false);
  }, 30_000);

  it('creates nothing outside git while the switch is off', async () => {
    const dir = tempDir('omc-auto-nogit-');
    const home = tempDir('omc-auto-home-');
    writeFileSync(join(dir, 'x.txt'), 'original\n');

    await userTurn(dir, home, {}, 'fix bug', [{ tool_name: 'Write', tool_input: { file_path: 'x.txt' } }]);

    expect(existsSync(join(home, 'omc-home', 'state', 'checkpoints'))).toBe(false);
  });
});
