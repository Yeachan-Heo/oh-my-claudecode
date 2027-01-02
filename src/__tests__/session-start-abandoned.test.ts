import { describe, expect, it, afterAll } from 'vitest';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { acquireFileLockSync, releaseFileLockSync } from '../lib/file-lock.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT_PATH = join(REPO_ROOT, 'scripts', 'session-start.mjs');
const STATE_LOCK_URL = pathToFileURL(join(REPO_ROOT, 'scripts', 'lib', 'state-lock.mjs')).href;
// The hook imports the notice module from dist, which CI builds before the tests; without it the cases are skipped.
const built = existsSync(join(REPO_ROOT, 'dist', 'features', 'abandoned', 'notice.js'));
const AT = '2026-12-31T10:00:00.000Z';

type Env = Record<string, string | undefined>;

interface Sandbox {
  root: string;
  home: string;
  project: string;
  omcHome: string;
  stateFile: string;
}

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function sandbox(): Sandbox {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-session-abandoned-')));
  roots.push(root);
  const home = join(root, 'home');
  const project = join(root, 'project');
  const omcHome = join(root, 'omc-home');
  mkdirSync(home);
  mkdirSync(project);
  // session-start validateCwd needs a workspace anchor (.git) in the project.
  execFileSync('git', ['init', '--quiet'], { cwd: project, stdio: 'ignore' });
  return { root, home, project, omcHome, stateFile: join(omcHome, 'state', 'abandoned', 'state.json') };
}

// The sweep is on and reports only: no case can signal a process that the test machine runs.
function hookEnv(box: Sandbox, overrides: Env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CLAUDE_PLUGIN_ROOT: REPO_ROOT,
    CLAUDE_CONFIG_DIR: join(box.root, 'claude'),
    HOME: box.home,
    USERPROFILE: box.home,
    OMC_HOME: box.omcHome,
    OMC_ABANDONED_CLEANUP: 'report',
  };
  delete env.OMC_TEAM_WORKER;
  delete env.OMC_HOOK_BACKGROUND_CHILD;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  for (const [name, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[name];
    else env[name] = value;
  }
  return env;
}

function runHook(box: Sandbox, overrides: Env = {}, input: Record<string, unknown> = {}) {
  return spawnSync(process.execPath, [SCRIPT_PATH], {
    cwd: box.project,
    input: JSON.stringify({ session_id: 'sess-abandoned', cwd: box.project, source: 'startup', ...input }),
    encoding: 'utf-8',
    env: hookEnv(box, overrides),
  });
}

function messageOf(stdout: string): string {
  return (JSON.parse(stdout) as { systemMessage?: string }).systemMessage ?? '';
}

function writeState(box: Sandbox, items: Record<string, unknown>[]): void {
  mkdirSync(dirname(box.stateFile), { recursive: true });
  writeFileSync(box.stateFile, JSON.stringify({ schema_version: 1, items }, null, 2));
}

function teamItem(name: string, cwd: string, key: string, state: string, evidence = 'leader gone'): Record<string, unknown> {
  return {
    key,
    kind: 'team',
    name,
    cwd,
    first_seen_at: AT,
    checked_at: AT,
    state,
    cause: 'leader_dead',
    evidence,
    notified_state: null,
    notified_at: null,
  };
}

function stoppedTeam(name: string, cwd: string, key: string): Record<string, unknown> {
  return teamItem(name, cwd, key, 'stopped');
}

function busyTeamText(name: string, cwd: string): string {
  return `[OMC] Team ${name} in ${cwd} lost its leader but is still working. Nothing was stopped. Take it over from a Claude session in that directory: omc team takeover ${name}`;
}

function refusedTeamText(name: string, cwd: string, evidence: string): string {
  return `[OMC] Team ${name} in ${cwd} lost its leader, but its workers could not all be stopped (${evidence}). See: omc doctor processes`;
}

// A team with one finished result. Without a leader session the team-mail block shows it at once.
function finishedTeam(box: Sandbox, name: string): void {
  const tasks = join(box.project, '.omc', 'state', 'team', name, 'tasks');
  mkdirSync(tasks, { recursive: true });
  const completedAt = new Date(Date.now() - 60_000).toISOString();
  const task = { id: '1', status: 'completed', owner: 'worker-1', result: `Result of ${name}.`, completed_at: completedAt };
  writeFileSync(join(tasks, 'task-1.json'), JSON.stringify(task));
}

// The detached sweep of a start gives up while this lock is held, so it cannot rewrite the state the case reads.
function runWithSweepLock(box: Sandbox, run: () => void): void {
  const lock = acquireFileLockSync(join(box.omcHome, 'state', 'abandoned', 'sweep.lock'));
  expect(lock).not.toBeNull();
  try {
    run();
  } finally {
    if (lock) releaseFileLockSync(lock);
  }
}

function contextOf(stdout: string): string {
  return (JSON.parse(stdout) as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext ?? '';
}

function stoppedTeamText(name: string, cwd: string): string {
  return `[OMC] Team ${name} in ${cwd} lost its leader and was idle, so its workers were stopped. Reports, tasks and worktrees are kept. From a Claude session in that directory run: omc team takeover ${name}. Then: omc team wake ${name}`;
}

// Holds the state lock from another process until the returned child is killed.
function holdStateLock(file: string): Promise<ChildProcess> {
  const source = `import { withStateFileLockSync } from ${JSON.stringify(STATE_LOCK_URL)};\n`
    + `withStateFileLockSync(${JSON.stringify(file)}, () => {\n`
    + `  process.stdout.write('locked\\n');\n`
    + `  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);\n`
    + `});`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', source], { stdio: ['ignore', 'pipe', 'ignore'] });
  return new Promise((resolve, reject) => {
    let out = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes('locked')) resolve(child);
    });
    child.once('exit', (code) => reject(new Error(`the lock holder exited with ${code}`)));
  });
}

describe.skipIf(!built)('session-start abandoned leftovers: notice and sweep', () => {
  it('shows a stopped team once: the next start does not repeat the message', () => {
    const box = sandbox();
    writeState(box, [stoppedTeam('api', box.project, 'team:api-instance:4242:start-a')]);
    const text = stoppedTeamText('api', box.project);
    // The detached sweep of a start gives up while this lock is held, so it cannot rewrite the state the second start reads.
    const lock = acquireFileLockSync(join(box.omcHome, 'state', 'abandoned', 'sweep.lock'));
    expect(lock).not.toBeNull();
    try {
      const first = runHook(box);
      expect(first.status).toBe(0);
      expect(messageOf(first.stdout)).toContain(text);
      const state = JSON.parse(readFileSync(box.stateFile, 'utf-8')) as { items: { notified_state: string | null }[] };
      expect(state.items[0]?.notified_state).toBe('stopped');

      const second = runHook(box);
      expect(second.status).toBe(0);
      expect(messageOf(second.stdout)).not.toContain(text);
    } finally {
      if (lock) releaseFileLockSync(lock);
    }
  });

  it.each<[string, Env, Record<string, unknown>]>([
    ['without OMC_ABANDONED_CLEANUP', { OMC_ABANDONED_CLEANUP: undefined }, {}],
    ['with OMC_ABANDONED_CLEANUP=0', { OMC_ABANDONED_CLEANUP: '0' }, {}],
    ['for a team helper', {}, { agent_id: 'helper-1' }],
    ['in a detached background child', { OMC_HOOK_BACKGROUND_CHILD: '1' }, {}],
  ])('shows nothing %s', (_label, overrides, input) => {
    const box = sandbox();
    writeState(box, [stoppedTeam('api', box.project, 'team:api-instance:4242:start-a')]);

    const result = runHook(box, overrides, input);
    expect(result.status).toBe(0);
    expect(messageOf(result.stdout)).not.toContain(stoppedTeamText('api', box.project));
  });

  it('starts normally when the state file is corrupt', () => {
    const box = sandbox();
    mkdirSync(dirname(box.stateFile), { recursive: true });
    writeFileSync(box.stateFile, '{not json');

    const result = runHook(box);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).continue).toBe(true);
  });

  it('starts normally, and shows nothing, while another process holds the state lock', async () => {
    const box = sandbox();
    writeState(box, [stoppedTeam('api', box.project, 'team:api-instance:4242:start-a')]);
    const holder = await holdStateLock(box.stateFile);
    try {
      const result = runHook(box);
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout).continue).toBe(true);
      expect(messageOf(result.stdout)).not.toContain(stoppedTeamText('api', box.project));
    } finally {
      holder.kill();
    }
  });

  it('shows two api teams in two directories as two lines, each with its own directory', () => {
    const box = sandbox();
    const dirA = join(box.root, 'api-a');
    const dirB = join(box.root, 'api-b');
    mkdirSync(dirA);
    mkdirSync(dirB);
    writeState(box, [
      stoppedTeam('api', dirA, 'team:api-a-instance:4242:start-a'),
      stoppedTeam('api', dirB, 'team:api-b-instance:4343:start-b'),
    ]);

    const result = runHook(box);
    expect(result.status).toBe(0);
    const message = messageOf(result.stdout);
    expect(message).toContain(stoppedTeamText('api', dirA));
    expect(message).toContain(stoppedTeamText('api', dirB));
    expect(message.split('\n').filter((line) => line.includes('Team api'))).toHaveLength(2);
  });

  it('shows a busy team that the team-mail block does not name, the fourth of four teams', () => {
    const box = sandbox();
    for (const name of ['alpha', 'beta', 'gamma', 'zeta']) finishedTeam(box, name);
    writeState(box, [teamItem('zeta', box.project, 'team:zeta-instance:4242:start-z', 'busy')]);

    runWithSweepLock(box, () => {
      const result = runHook(box);
      expect(result.status).toBe(0);
      const context = contextOf(result.stdout);
      expect(context).toContain('[TEAM MAIL] Team work is waiting in this project: alpha (');
      expect(context).toContain('and 1 more teams');
      expect(context).not.toContain('zeta');
      expect(messageOf(result.stdout)).toContain(busyTeamText('zeta', box.project));
    });
  });

  it('shows a busy team when the team-mail block is in its short form', () => {
    const box = sandbox();
    for (const name of ['alpha', 'beta', 'gamma']) finishedTeam(box, name);
    writeState(box, [teamItem('alpha', box.project, 'team:alpha-instance:4242:start-a', 'busy')]);

    runWithSweepLock(box, () => {
      // A budget of 400 characters leaves the short form of the three teams, not the full one.
      const result = runHook(box, { OMC_SESSION_START_CONTEXT_BUDGET: '400' });
      expect(result.status).toBe(0);
      const context = contextOf(result.stdout);
      expect(context).toContain('[TEAM MAIL] Team work is waiting in: alpha, beta, gamma');
      expect(context).not.toContain('read it:');
      expect(messageOf(result.stdout)).toContain(busyTeamText('alpha', box.project));
    });
  });

  it('shows a refused team that the full team-mail block names', () => {
    const box = sandbox();
    finishedTeam(box, 'api');
    writeState(box, [teamItem('api', box.project, 'team:api-instance:4242:start-a', 'refused', 'a worker is still running')]);

    runWithSweepLock(box, () => {
      const result = runHook(box);
      expect(result.status).toBe(0);
      expect(contextOf(result.stdout)).toContain('[TEAM MAIL] Team work is waiting in this project: api (');
      expect(messageOf(result.stdout)).toContain(refusedTeamText('api', box.project, 'a worker is still running'));
    });
  });

  it('keeps the abandoned notice ahead of the other messages for the user', () => {
    const box = sandbox();
    writeState(box, [teamItem('api', box.project, 'team:api-instance:4242:start-a', 'busy')]);

    runWithSweepLock(box, () => {
      // The retired preflight setting adds a message of its own, which the notice must precede.
      const result = runHook(box, { OMC_AGENT_PREFLIGHT_CONTEXT_THRESHOLD: '1' });
      expect(result.status).toBe(0);
      const message = messageOf(result.stdout);
      expect(message.startsWith(busyTeamText('api', box.project))).toBe(true);
      expect(message).toContain('OMC_AGENT_PREFLIGHT_CONTEXT_THRESHOLD is retired');
    });
  });
});

// Creating a symbolic link needs a privilege on Windows, so these cases run on POSIX systems.
describe.skipIf(!built || process.platform === 'win32')('session-start does not write through a link', () => {
  // The reconcile cases need a Linux boot id, which marks a session as left by an earlier boot.
  const linuxBootId = process.platform === 'linux' && existsSync('/proc/sys/kernel/random/boot_id');

  function stateFile(box: Sandbox, ...parts: string[]): string {
    return join(box.project, '.omc', 'state', ...parts);
  }

  function earlierBootMarker(box: Sandbox, sessionId: string): void {
    const dir = stateFile(box, 'sessions', sessionId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'session-started.json'), JSON.stringify({ session_id: sessionId, started_at: AT, boot_id: 'boot-of-an-earlier-start' }));
  }

  it('leaves the file that a session-started marker links to unchanged, and starts normally', () => {
    const box = sandbox();
    const target = join(box.root, 'outside-marker.json');
    writeFileSync(target, 'keep');
    const marker = stateFile(box, 'sessions', 'sess-abandoned', 'session-started.json');
    mkdirSync(dirname(marker), { recursive: true });
    symlinkSync(target, marker);

    const result = runHook(box);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).continue).toBe(true);
    expect(readFileSync(target, 'utf-8')).toBe('keep');
  });

  it('writes no session-started marker or last-start record into a sessions folder that is a link', () => {
    const box = sandbox();
    const elsewhere = join(box.root, 'elsewhere');
    mkdirSync(elsewhere);
    const sessionDir = stateFile(box, 'sessions', 'sess-abandoned');
    mkdirSync(dirname(sessionDir), { recursive: true });
    symlinkSync(elsewhere, sessionDir);

    const result = runHook(box);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).continue).toBe(true);
    expect(existsSync(join(elsewhere, 'session-started.json'))).toBe(false);
    expect(existsSync(join(elsewhere, 'last-start.json'))).toBe(false);
  });

  it.skipIf(!linuxBootId)('leaves the mission state that is a link to another file unchanged', () => {
    const box = sandbox();
    const target = join(box.root, 'outside-mission.json');
    const original = JSON.stringify({ missions: [{ id: 'mission-sess-old', source: 'session' }] });
    writeFileSync(target, original);
    mkdirSync(stateFile(box), { recursive: true });
    symlinkSync(target, stateFile(box, 'mission-state.json'));
    earlierBootMarker(box, 'sess-old');

    const result = runHook(box);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).continue).toBe(true);
    expect(readFileSync(target, 'utf-8')).toBe(original);
  });

  it.skipIf(!linuxBootId)('writes no ended record through a dangling link', () => {
    const box = sandbox();
    const target = join(box.root, 'outside-ended.json');
    const sessions = join(box.project, '.omc', 'sessions');
    mkdirSync(sessions, { recursive: true });
    symlinkSync(target, join(sessions, 'sess-old.json'));
    earlierBootMarker(box, 'sess-old');

    const result = runHook(box);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).continue).toBe(true);
    expect(existsSync(target)).toBe(false);
  });
});
