import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkpointIdForTurn, listCheckpoints } from '../features/checkpoint/index.js';
// @ts-expect-error Hook helper is a JS module loaded directly by the tests; it has no declaration file.
import { AUTO_CHECKPOINT_STREAK_NOTICE, AUTO_CHECKPOINT_TIMEOUT_NOTICE, onPreTool, onTurn, saveWork } from '../../scripts/lib/auto-checkpoint.mjs';
// @ts-expect-error Launcher is a JS module loaded directly by the tests; it has no declaration file.
import { startCheckpointWarmup } from '../../scripts/lib/checkpoint-warmup-launch.mjs';

const WARMUP_SCRIPT = fileURLToPath(new URL('../../scripts/checkpoint-warmup.mjs', import.meta.url));
const WARMUP_TEXT = 'indexes the files in the background';

const dirs: string[] = [];
const savedWarmupSwitch = process.env.OMC_CHECKPOINT_WARMUP;

/** Sets OMC_CHECKPOINT_WARMUP to a value, or unsets it for undefined. The afterEach below puts back the value the run started with. */
function setWarmupSwitch(value: string | undefined): void {
  if (value === undefined) delete process.env.OMC_CHECKPOINT_WARMUP;
  else process.env.OMC_CHECKPOINT_WARMUP = value;
}

afterEach(() => {
  vi.unstubAllEnvs();
  setWarmupSwitch(savedWarmupSwitch);
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

/** A repository with one commit and one untracked file that the snapshot takes. */
function gitRepo(): string {
  const dir = tempDir('omc-warm-repo-');
  git(dir, ['init', '-q']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(dir, 'a.txt'), 'a\n');
  git(dir, ['add', 'a.txt']);
  git(dir, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init']);
  return dir;
}

/** A PreToolUse call of the Write tool, the first write of the agent in the current turn. */
function writeCall(cwd: string, stateDir: string, extra: Record<string, unknown>): Promise<string | undefined> {
  return onPreTool({ sessionId: 's1', toolName: 'Write', agentId: 'ag1', cwd, stateDir, ...extra });
}

/** The automatic points of turn 1 that the repository of cwd lists; a linked worktree lists the points of its project too. */
function turnOnePoints(cwd: string) {
  return listCheckpoints(cwd).filter((entry) => entry.label.startsWith('auto t1 '));
}

describe('without OMC_CHECKPOINT_WARMUP=1', () => {
  beforeEach(() => setWarmupSwitch(undefined));

  it.each([
    ['unset', undefined],
    ['0', '0'],
    ['true', 'true'],
  ])('starts no warm-up and keeps the old notice once a session when the switch is %s', async (_label: string, value: string | undefined) => {
    setWarmupSwitch(value);
    vi.stubEnv('OMC_AUTO_COMMIT', '');
    const dir = gitRepo();
    const stateDir = tempDir('omc-warm-state-');
    const startWarmup = vi.fn((_directory: string, _options: unknown) => true);
    const notices: Array<string | undefined> = [];
    for (const turn of [1, 2]) {
      await onTurn({ sessionId: 's1', prompt: `turn ${turn}`, cwd: dir, stateDir });
      notices.push(await writeCall(dir, stateDir, { timeoutMs: 0, startWarmup }));
    }

    expect(startWarmup).not.toHaveBeenCalled();
    expect(notices).toEqual([AUTO_CHECKPOINT_TIMEOUT_NOTICE, undefined]);
    // The state keeps no counter of the warm-up: it is the state of the hook without warm-up.
    const state = JSON.parse(readFileSync(join(stateDir, 'sessions', 's1', 'auto-checkpoint.json'), 'utf8'));
    expect(state).not.toHaveProperty('snapshotTimeoutTurns');
    expect(state).not.toHaveProperty('lastTimeoutTurn');
  });

  it('never gives the streak notice, however many turns time out', async () => {
    vi.stubEnv('OMC_AUTO_COMMIT', '');
    const dir = gitRepo();
    const stateDir = tempDir('omc-warm-state-');
    const startWarmup = vi.fn((_directory: string, _options: unknown) => false);
    const notices: Array<string | undefined> = [];
    for (const turn of [1, 2, 3]) {
      await onTurn({ sessionId: 's1', prompt: `turn ${turn}`, cwd: dir, stateDir });
      notices.push(await writeCall(dir, stateDir, { timeoutMs: 0, startWarmup }));
    }

    expect(notices).toEqual([AUTO_CHECKPOINT_TIMEOUT_NOTICE, undefined, undefined]);
    expect(notices).not.toContain(AUTO_CHECKPOINT_STREAK_NOTICE);
  });

  it('does not reset the notice after a turn that gets its point', async () => {
    vi.stubEnv('OMC_AUTO_COMMIT', '');
    const dir = gitRepo();
    const stateDir = tempDir('omc-warm-state-');
    const startWarmup = vi.fn((_directory: string, _options: unknown) => false);
    await onTurn({ sessionId: 's1', prompt: 'turn 1', cwd: dir, stateDir });
    expect(await writeCall(dir, stateDir, { timeoutMs: 0, startWarmup })).toBe(AUTO_CHECKPOINT_TIMEOUT_NOTICE);

    await onTurn({ sessionId: 's1', prompt: 'turn 2', cwd: dir, stateDir });
    expect(await writeCall(dir, stateDir, { startWarmup })).toBeUndefined();
    expect(listCheckpoints(dir).some((entry) => entry.label.startsWith('auto t2 '))).toBe(true);

    await onTurn({ sessionId: 's1', prompt: 'turn 3', cwd: dir, stateDir });
    expect(await writeCall(dir, stateDir, { timeoutMs: 0, startWarmup })).toBeUndefined();
  });
});

describe('turn point and work point of a call', () => {
  beforeEach(() => setWarmupSwitch(undefined));

  it('takes the turn point of a tool of the OMC server in the project and in the session directory, and a write after it takes none more', async () => {
    vi.stubEnv('OMC_AUTO_COMMIT', '');
    const project = gitRepo();
    const session = gitRepo();
    vi.stubEnv('CLAUDE_PROJECT_DIR', project);
    const stateDir = tempDir('omc-warm-state-');
    await onTurn({ sessionId: 's1', prompt: 'rename', cwd: session, stateDir });

    await onPreTool({ sessionId: 's1', toolName: 'python_repl', agentId: 'ag1', cwd: session, stateDir });
    await onPreTool({ sessionId: 's1', toolName: 'Write', agentId: 'ag1', cwd: session, stateDir });

    expect(turnOnePoints(project)).toHaveLength(1);
    expect(turnOnePoints(session)).toHaveLength(1);
  });

  it('takes one turn point for the project and a session directory in the same repository', async () => {
    vi.stubEnv('OMC_AUTO_COMMIT', '');
    const project = gitRepo();
    const sub = join(project, 'sub');
    mkdirSync(sub);
    vi.stubEnv('CLAUDE_PROJECT_DIR', project);
    const stateDir = tempDir('omc-warm-state-');
    await onTurn({ sessionId: 's1', prompt: 'rename', cwd: sub, stateDir });

    await onPreTool({ sessionId: 's1', toolName: 'python_repl', agentId: 'ag1', cwd: sub, stateDir });
    await onPreTool({ sessionId: 's1', toolName: 'Write', agentId: 'ag1', cwd: project, stateDir });

    expect(turnOnePoints(project)).toHaveLength(1);
  });

  it('gives a linked worktree of the project a turn point of its own, and the turn alias names the worktree', async () => {
    vi.stubEnv('OMC_AUTO_COMMIT', '');
    const project = gitRepo();
    const worktree = join(tempDir('omc-warm-worktree-'), 'wt');
    git(project, ['worktree', 'add', '-q', '--detach', worktree]);
    writeFileSync(join(worktree, 'only-here.txt'), 'worktree\n');
    vi.stubEnv('CLAUDE_PROJECT_DIR', project);
    const stateDir = tempDir('omc-warm-state-');
    await onTurn({ sessionId: 's1', prompt: 'rename', cwd: worktree, stateDir });

    await onPreTool({ sessionId: 's1', toolName: 'python_repl', agentId: 'ag1', cwd: worktree, stateDir });

    expect(git(worktree, ['show', `${checkpointIdForTurn(worktree, 1)}:only-here.txt`])).toBe('worktree');
  });

  it('gives a write in a linked worktree its point after the project took one in the same turn', async () => {
    vi.stubEnv('OMC_AUTO_COMMIT', '');
    const project = gitRepo();
    const worktree = join(tempDir('omc-warm-worktree-'), 'wt');
    git(project, ['worktree', 'add', '-q', '--detach', worktree]);
    writeFileSync(join(worktree, 'only-here.txt'), 'worktree\n');
    const stateDir = tempDir('omc-warm-state-');
    await onTurn({ sessionId: 's1', prompt: 'rename', cwd: project, stateDir });
    await writeCall(project, stateDir, {});

    await writeCall(worktree, stateDir, {});

    expect(turnOnePoints(worktree)).toHaveLength(2);
  });

  it('keeps the work point of a session directory outside git when the program runs in the project', async () => {
    vi.stubEnv('OMC_PRESERVE_DIRTY', '1');
    vi.stubEnv('OMC_AUTO_CHECKPOINT', '1');
    vi.stubEnv('OMC_HOME', tempDir('omc-warm-home-'));
    vi.stubEnv('CLAUDE_PROJECT_DIR', gitRepo());
    const session = tempDir('omc-warm-plain-');
    const stateDir = tempDir('omc-warm-state-');

    await saveWork({ sessionId: 's1', toolName: 'research_exec', input: {}, cwd: session, stateDir });

    expect(listCheckpoints(session, { shadowFallback: true })).toHaveLength(1);
  });
});

describe('warm-up after a timed-out snapshot', () => {
  beforeEach(() => setWarmupSwitch('1'));

  it('starts the warm-up of the repository and says so in the timeout notice', async () => {
    vi.stubEnv('OMC_AUTO_COMMIT', '');
    const dir = gitRepo();
    const stateDir = tempDir('omc-warm-state-');
    const startWarmup = vi.fn((_directory: string, _options: unknown) => true);
    await onTurn({ sessionId: 's1', prompt: 'fix bug', cwd: dir, stateDir });

    const notice = await writeCall(dir, stateDir, { timeoutMs: 0, startWarmup });

    expect(startWarmup).toHaveBeenCalledTimes(1);
    expect(startWarmup.mock.calls[0][0]).toBe(dir);
    expect(notice).toContain(AUTO_CHECKPOINT_TIMEOUT_NOTICE);
    expect(notice).toContain(WARMUP_TEXT);
  });

  it('leaves the warm-up out of the notice when the warm-up does not start', async () => {
    vi.stubEnv('OMC_AUTO_COMMIT', '');
    const dir = gitRepo();
    const stateDir = tempDir('omc-warm-state-');
    const startWarmup = vi.fn((_directory: string, _options: unknown) => false);
    await onTurn({ sessionId: 's1', prompt: 'fix bug', cwd: dir, stateDir });

    const notice = await writeCall(dir, stateDir, { timeoutMs: 0, startWarmup });

    expect(startWarmup).toHaveBeenCalledTimes(1);
    expect(notice).toBe(AUTO_CHECKPOINT_TIMEOUT_NOTICE);
  });

  it('starts the warm-up once for a directory outside git, too', async () => {
    vi.stubEnv('OMC_AUTO_COMMIT', '');
    vi.stubEnv('OMC_AUTO_CHECKPOINT', '1');
    const dir = tempDir('omc-warm-plain-');
    const stateDir = tempDir('omc-warm-state-');
    const startWarmup = vi.fn((_directory: string, _options: unknown) => false);
    await onTurn({ sessionId: 's1', prompt: 'fix bug', cwd: dir, stateDir });

    await writeCall(dir, stateDir, { timeoutMs: 0, startWarmup });

    expect(startWarmup).toHaveBeenCalledTimes(1);
  });

  it('gives the timeout notice on the first timed-out turn and the streak notice on the third, once', async () => {
    vi.stubEnv('OMC_AUTO_COMMIT', '');
    const dir = gitRepo();
    const stateDir = tempDir('omc-warm-state-');
    const startWarmup = vi.fn((_directory: string, _options: unknown) => false);
    const notices: Array<string | undefined> = [];

    for (const turn of [1, 2, 3]) {
      await onTurn({ sessionId: 's1', prompt: `turn ${turn}`, cwd: dir, stateDir });
      notices.push(await writeCall(dir, stateDir, { timeoutMs: 0, startWarmup }));
    }

    expect(notices).toEqual([AUTO_CHECKPOINT_TIMEOUT_NOTICE, undefined, AUTO_CHECKPOINT_STREAK_NOTICE]);
  });

  it('lets the timeout notice come back after a turn that gets its point', async () => {
    vi.stubEnv('OMC_AUTO_COMMIT', '');
    const dir = gitRepo();
    const stateDir = tempDir('omc-warm-state-');
    const startWarmup = vi.fn((_directory: string, _options: unknown) => false);
    for (const turn of [1, 2]) {
      await onTurn({ sessionId: 's1', prompt: `turn ${turn}`, cwd: dir, stateDir });
      await writeCall(dir, stateDir, { timeoutMs: 0, startWarmup });
    }

    await onTurn({ sessionId: 's1', prompt: 'turn 3', cwd: dir, stateDir });
    expect(await writeCall(dir, stateDir, { startWarmup })).toBeUndefined();
    expect(listCheckpoints(dir).some((entry) => entry.label.startsWith('auto t3 '))).toBe(true);

    await onTurn({ sessionId: 's1', prompt: 'turn 4', cwd: dir, stateDir });
    expect(await writeCall(dir, stateDir, { timeoutMs: 0, startWarmup })).toBe(AUTO_CHECKPOINT_TIMEOUT_NOTICE);
  });

  it('does not count a turn that got its point in the streak of timed-out turns', async () => {
    vi.stubEnv('OMC_AUTO_COMMIT', '');
    const dir = gitRepo();
    const stateDir = tempDir('omc-warm-state-');
    const startWarmup = vi.fn((_directory: string, _options: unknown) => false);
    const notices: Array<string | undefined> = [];
    // Turn 1: the main agent gets its point, and the subagent's snapshot times out in the same turn. Turns 2 and 3: only the subagent writes.
    await onTurn({ sessionId: 's1', prompt: 'turn 1', cwd: dir, stateDir });
    expect(await writeCall(dir, stateDir, { startWarmup })).toBeUndefined();
    notices.push(await writeCall(dir, stateDir, { agentId: 'sub1', timeoutMs: 0, startWarmup }));
    for (const turn of [2, 3]) {
      await onTurn({ sessionId: 's1', prompt: `turn ${turn}`, cwd: dir, stateDir });
      notices.push(await writeCall(dir, stateDir, { agentId: 'sub1', timeoutMs: 0, startWarmup }));
    }

    expect(notices).toEqual([AUTO_CHECKPOINT_TIMEOUT_NOTICE, undefined, undefined]);
  });

  it('gives the timeout notice without the warm-up text when starting the warm-up throws', async () => {
    vi.stubEnv('OMC_AUTO_COMMIT', '');
    const dir = gitRepo();
    const stateDir = tempDir('omc-warm-state-');
    const startWarmup = vi.fn((_directory: string, _options: unknown): boolean => {
      throw new Error('spawn failed');
    });
    await onTurn({ sessionId: 's1', prompt: 'fix bug', cwd: dir, stateDir });

    const notice = await writeCall(dir, stateDir, { timeoutMs: 0, startWarmup });

    expect(startWarmup).toHaveBeenCalledTimes(1);
    expect(notice).toBe(AUTO_CHECKPOINT_TIMEOUT_NOTICE);
  });

  it('names the second directory of a call that the time limit skipped, after the first one timed out', async () => {
    vi.stubEnv('OMC_AUTO_COMMIT', '');
    vi.stubEnv('CLAUDE_PROJECT_DIR', '');
    const dir = gitRepo();
    const other = gitRepo();
    const stateDir = tempDir('omc-warm-state-');
    const startWarmup = vi.fn((_directory: string, _options: unknown) => false);
    await onTurn({ sessionId: 's1', prompt: 'fix bug', cwd: dir, stateDir });

    const notice = await writeCall(dir, stateDir, {
      toolName: 'mcp__t__python_repl',
      input: { projectDir: other },
      timeoutMs: 0,
      startWarmup,
    });

    expect(notice).toContain(AUTO_CHECKPOINT_TIMEOUT_NOTICE);
    expect(notice).toContain(`OMC skipped the checkpoint of ${other}: the time limit of this call ran out`);
  });

  it('runs as a process: writes the index of the repository and exits 0', () => {
    const dir = gitRepo();
    writeFileSync(join(dir, 'big.txt'), 'x'.repeat(2048));

    const result = spawnSync(process.execPath, [WARMUP_SCRIPT, dir], { encoding: 'utf8', timeout: 60_000 });

    expect(result.status).toBe(0);
    const index = join(dir, '.git', 'omc-checkpoint-index');
    expect(existsSync(index)).toBe(true);
    const tracked = execFileSync('git', ['ls-files'], { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_INDEX_FILE: index } });
    expect(tracked).toContain('big.txt');
  });

  describe('startCheckpointWarmup', () => {
    it('starts the warm-up script as a detached child and does not wait for it', () => {
      const child = { on: vi.fn(), unref: vi.fn() };
      const spawn = vi.fn((_command: string, _args: string[], _options: object) => child);

      expect(startCheckpointWarmup('/repo', { env: {}, spawn })).toBe(true);

      const [command, args, options] = spawn.mock.calls[0];
      expect(command).toBe(process.execPath);
      expect(existsSync(args[0])).toBe(true);
      expect(args[1]).toBe('/repo');
      expect(options).toMatchObject({ detached: true });
      expect(child.unref).toHaveBeenCalledTimes(1);
    });

    it('starts nothing from a background child', () => {
      const spawn = vi.fn((_command: string, _args: string[], _options: object) => ({ on: vi.fn(), unref: vi.fn() }));

      expect(startCheckpointWarmup('/repo', { env: { OMC_HOOK_BACKGROUND_CHILD: '1' }, spawn })).toBe(false);
      expect(spawn).not.toHaveBeenCalled();
    });
  });
});
