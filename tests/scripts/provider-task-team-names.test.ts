// Regression tests for the team-name guards of provider-task.cjs. Each test runs the CLI in a temporary directory with a
// stub omc (it only logs its arguments) and a redirected state root, so no omc, no executor and no provider call runs.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..');
const PROVIDER_TASK = join(REPO, 'scripts', 'provider', 'provider-task.cjs');
const STATE_ROOT = join(REPO, 'scripts', 'lib', 'state-root.cjs');
const requireCjs = createRequire(import.meta.url);
const { resolveOmcStateRoot } = requireCjs(STATE_ROOT) as { resolveOmcStateRoot: (directory: string) => Promise<string> };

const ID = 'abcd1234';
const TEXT = `ptask-${ID} fix login`;

let dir: string;
let work: string;
let omcLog: string;
let stateEnv: NodeJS.ProcessEnv;
let savedStateEnv: Record<string, string | undefined>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'provider-task-names-'));
  work = join(dir, 'work');
  mkdirSync(work, { recursive: true });
  omcLog = join(dir, 'omc-calls.log');
  const omcStub = join(dir, 'omc-stub.sh');
  writeFileSync(omcStub, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${omcLog}'\nexit 0\n`, { mode: 0o755 });
  const teamStub = join(dir, 'team-stub.sh');
  writeFileSync(teamStub, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const profilesFile = join(dir, 'providers.jsonc');
  writeFileSync(profilesFile, JSON.stringify({
    defaultProfile: 'tests',
    profiles: { tests: { baseUrl: 'http://127.0.0.1:9/v1', apiKey: { file: join(dir, 'key') }, models: { opus: { id: 'opus-tests' }, sonnet: { id: 'sonnet-tests' } } } },
  }), 'utf8');
  const stateDir = join(dir, 'omc-state');
  stateEnv = {
    ...process.env,
    ANTHROPIC_BASE_URL: '',
    CLAUDE_PLUGIN_ROOT: '',
    OMC_PROVIDER: '',
    OMC_PROVIDER_PROFILES_FILE: profilesFile,
    OMC_PROVIDER_STATE_DIR: join(dir, 'provider'),
    OMC_STATE_DIR: stateDir,
    OMC_PROVIDER_TASK_OMC_BIN: omcStub,
    OMC_PROVIDER_TASK_TEAM_BIN: teamStub,
  };
  // resolveOmcStateRoot reads process.env, so the test resolves the team root the way the CLI child does: under the same
  // OMC_STATE_DIR. Without it the test writes its team states under the home of the test run, where the child never looks.
  savedStateEnv = { OMC_STATE_DIR: process.env.OMC_STATE_DIR, CLAUDE_PLUGIN_ROOT: process.env.CLAUDE_PLUGIN_ROOT };
  process.env.OMC_STATE_DIR = stateDir;
  process.env.CLAUDE_PLUGIN_ROOT = '';
});
afterEach(() => {
  for (const [key, value] of Object.entries(savedStateEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

const run = (args: string[]) => spawnSync(process.execPath, [PROVIDER_TASK, ...args], { encoding: 'utf8', env: stateEnv, timeout: 30000 });
const tasksDir = () => join(dir, 'provider', 'tasks');
const taskFiles = () => (existsSync(tasksDir()) ? readdirSync(tasksDir()).filter((n) => n.endsWith('.json')) : []);
const taskFile = () => JSON.parse(readFileSync(join(tasksDir(), `${ID}.json`), 'utf8'));
const omcCalls = () => (existsSync(omcLog) ? readFileSync(omcLog, 'utf8').trim().split('\n').filter(Boolean) : []);
const teamRoot = async () => join(await resolveOmcStateRoot(work), 'state', 'team');

function writeTask(record: Record<string, unknown>) {
  mkdirSync(tasksDir(), { recursive: true });
  writeFileSync(join(tasksDir(), `${ID}.json`), JSON.stringify(record), 'utf8');
}
async function writeTeamState(name: string, task: string) {
  const d = join(await teamRoot(), name);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'config.json'), JSON.stringify({ task, lifecycle_state: 'active' }), 'utf8');
}

describe('provider-task: a suffixed team state of the same task', () => {
  // fork issue #11, finding 1: the recorded name carries the suffix -2, its directory is absent and the task's state
  // stands under -3. The guard must refuse the shutdown by the recorded name, not take the absence of a state as proof.
  it('kill refuses to shut down the recorded suffixed name while a state of the task stands under another suffix', async () => {
    writeTask({ id: ID, team: `ptask-${ID}-fix-login-2`, text: TEXT, cwd: work, start: new Date().toISOString() });
    await writeTeamState(`ptask-${ID}-fix-login-3`, TEXT);
    const killed = run(['kill', ID]);
    expect(killed.status, `kill is refused: ${killed.stderr}`).toBe(1);
    expect(killed.stderr, 'the refusal names the shutdown it did not run').toMatch(/nothing shut down by that name/);
    expect(omcCalls(), 'no omc shutdown by the recorded name').toEqual([]);
    expect(taskFile().killed, 'no killed stamp is written').toBeUndefined();
  });

  // fork issue #12, finding 1: a record without task text (so the wrong-team guard does not decide), its recorded
  // name absent, a suffixed state of this task present. The removal must not be stamped as cleaned.
  it('reject does not stamp cleaned when a suffixed team state of the task survives the shutdown', async () => {
    writeTask({ id: ID, team: `ptask-${ID}-fix-login-2`, cwd: work });
    await writeTeamState(`ptask-${ID}-fix-login-3`, TEXT);
    const rejected = run(['reject', ID]);
    expect(rejected.status, `reject reports the surviving team: ${rejected.stdout} ${rejected.stderr}`).toBe(1);
    expect(taskFile().cleaned, 'no cleaned stamp while the suffixed state stands').toBeUndefined();
  });
});

describe('provider-task start: an unlistable team state root', () => {
  // fork issue #11, finding 2: the team root exists but cannot be listed (here: a regular file in its place, which
  // makes readdir fail with ENOTDIR). No free name can be proven, so start must refuse before it writes a task file.
  it('start refuses to take a team name and writes no task file', async () => {
    const root = await teamRoot();
    mkdirSync(dirname(root), { recursive: true });
    writeFileSync(root, 'not a directory\n', 'utf8');
    const started = run(['start', '--cwd', work, 'fix login']);
    expect(started.status, `start is refused: ${started.stdout} ${started.stderr}`).toBe(1);
    expect(started.stderr, 'the refusal comes from the unlistable team root, not from an earlier gate').toMatch(/cannot be listed, so no free team name can be proven/);
    expect(taskFiles(), 'the refused start leaves no task file').toEqual([]);
  });
});
