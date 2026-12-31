import { afterAll, beforeEach, afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { provisionStandaloneStateLockBridge } from '../installer/index.js';
import { copyHookLibDir } from './helpers/hook-lib.js';

// The standalone SessionStart template records a team worker's conversation like the plugin hook does. It runs from the layout
// the installer writes: hooks/session-start.mjs beside hooks/lib.

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TEMPLATE_ROOT = mkdtempSync(join(tmpdir(), 'omc-worker-conversation-template-'));
const TEMPLATE_PATH = join(TEMPLATE_ROOT, 'hooks', 'session-start.mjs');
copyHookLibDir(join(TEMPLATE_ROOT, 'hooks', 'lib'));
copyFileSync(join(REPO_ROOT, 'templates', 'hooks', 'session-start.mjs'), TEMPLATE_PATH);
provisionStandaloneStateLockBridge(REPO_ROOT, join(TEMPLATE_ROOT, 'hooks', 'lib', 'state-lock.mjs'));
afterAll(() => rmSync(TEMPLATE_ROOT, { recursive: true, force: true }));

const SESSION_ID = 'sess-worker-1';
const WORKER = 'worker-1';
const HOST_PID = '4242';

interface Fixture {
  root: string;
  project: string;
  home: string;
  stateRoot: string;
  workerDir: string;
}

let fixture: Fixture;

function runTemplate(extraEnv: Record<string, string>) {
  // Team variables come only from extraEnv, so the run does not inherit them from a team worker that runs the tests.
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: fixture.home, USERPROFILE: fixture.home, OMC_NOTIFY: '0' };
  for (const name of ['OMC_TEAM_WORKER', 'OMC_TEAM_STATE_ROOT', 'OMC_WORKER_LAUNCH_ATTEMPT_ID', 'OMC_SESSION_OWNER_PID']) {
    delete env[name];
  }
  return spawnSync(process.execPath, [TEMPLATE_PATH], {
    input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: SESSION_ID, cwd: fixture.project }),
    encoding: 'utf-8',
    env: { ...env, ...extraEnv },
    timeout: 15000,
  });
}

describe('templates/hooks/session-start.mjs records the team worker conversation', () => {
  beforeEach(() => {
    const root = mkdtempSync(join(tmpdir(), 'omc-worker-conversation-'));
    const project = join(root, 'project');
    const home = join(root, 'home');
    // The team state root holds the worker directory, so only the team variables decide whether a record is written.
    const stateRoot = join(root, 'team-state');
    const workerDir = join(stateRoot, 'workers', WORKER);
    mkdirSync(project, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(workerDir, { recursive: true });
    execFileSync('git', ['init', '--quiet'], { cwd: project, stdio: 'ignore' });
    fixture = { root, project, home, stateRoot, workerDir };
  });

  afterEach(() => {
    rmSync(fixture.root, { recursive: true, force: true });
  });

  it('writes provider-session.json with the session id when run as a team worker', () => {
    const result = runTemplate({
      OMC_TEAM_WORKER: `team-1/${WORKER}`,
      OMC_TEAM_STATE_ROOT: fixture.stateRoot,
      OMC_WORKER_LAUNCH_ATTEMPT_ID: 'launch-attempt-1',
      OMC_SESSION_OWNER_PID: HOST_PID,
    });
    expect(result.status).toBe(0);
    const record = JSON.parse(readFileSync(join(fixture.workerDir, 'provider-session.json'), 'utf-8'));
    expect(record).toMatchObject({
      schema_version: 1,
      provider: 'claude',
      session_id: SESSION_ID,
      launch_attempt_id: 'launch-attempt-1',
      host_pid: Number(HOST_PID),
      source: 'hook',
    });
  });

  it('writes nothing outside a team and still exits 0', () => {
    const result = runTemplate({
      OMC_TEAM_STATE_ROOT: fixture.stateRoot,
      OMC_WORKER_LAUNCH_ATTEMPT_ID: 'launch-attempt-1',
      OMC_SESSION_OWNER_PID: HOST_PID,
    });
    expect(result.status).toBe(0);
    expect(existsSync(join(fixture.workerDir, 'provider-session.json'))).toBe(false);
  });
});
