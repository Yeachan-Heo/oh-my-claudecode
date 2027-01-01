import { describe, expect, it, afterAll } from 'vitest';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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

function stoppedTeam(name: string, cwd: string, key: string): Record<string, unknown> {
  return {
    key,
    kind: 'team',
    name,
    cwd,
    first_seen_at: AT,
    checked_at: AT,
    state: 'stopped',
    cause: 'leader_dead',
    evidence: 'leader gone',
    notified_state: null,
    notified_at: null,
  };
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
});
