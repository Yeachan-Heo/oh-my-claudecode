import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

vi.mock('../../../tools/python-repl/bridge-manager.js', () => ({
  cleanupBridgeSessions: vi.fn(async () => ({
    requestedSessions: 0,
    foundSessions: 0,
    terminatedSessions: 0,
    errors: [],
  })),
}));

import { absPath, TeamPaths } from '../../../team/state-paths.js';
import { saveTeamConfig } from '../../../team/monitor.js';
import { rebindSessionOwnedTeamsOnTransition } from '../index.js';
import { recordTeamLeaderTransition } from '../team-leader-transition.js';

const TEAM = 'handover-hooks-team';
const INSTANCE = '33333333-3333-4333-8333-333333333331';
const OLD_SESSION = '44444444-4444-4444-8444-444444444441';
const NEW_SESSION = '44444444-4444-4444-8444-444444444442';
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

let dir: string;
let previousOwnerPid: string | undefined;

function markerPath(): string {
  return path.join(dir, '.omc', 'state', 'team-leader-transition', `${process.pid}.json`);
}

function readConfig(): { leader_session_id?: string; leader_process?: { pid: number }; state_revision: number } {
  return JSON.parse(fs.readFileSync(absPath(dir, TeamPaths.config(TEAM)), 'utf8'));
}

function writeTeam(leaderSessionId: string): void {
  const configPath = absPath(dir, TeamPaths.config(TEAM));
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify({
    name: TEAM,
    task: 'handover',
    worker_count: 1,
    max_workers: 20,
    workers: [{ name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [] }],
    agent_type: 'claude',
    worker_launch_mode: 'interactive',
    created_at: new Date().toISOString(),
    tmux_session: `${TEAM}:0`,
    next_task_id: 1,
    leader_pane_id: null,
    hud_pane_id: null,
    resize_hook_name: null,
    resize_hook_target: null,
    state_revision: 1,
    instance_id: INSTANCE,
    leader_session_id: leaderSessionId,
  }));
  fs.writeFileSync(absPath(dir, TeamPaths.manifest(TEAM)), JSON.stringify({
    name: TEAM,
    instance_id: INSTANCE,
    leader: { worker_id: 'leader', role: 'leader', session_id: leaderSessionId },
  }));
}

interface PluginHookRun { stdout: string; stderr: string }

// Runs a plugin hook script the way Claude Code does: the payload on stdin, the host pid in OMC_SESSION_OWNER_PID.
// The hook's stdout and stderr come back so an assertion on its effect can print why the hook did nothing.
// A run that does not start or exits non-zero throws with both streams in the message.
function runPluginHook(script: string, payload: Record<string, unknown>, env: Record<string, string> = {}): PluginHookRun {
  const run = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', script)], {
    input: JSON.stringify(payload),
    cwd: dir,
    env: {
      ...process.env,
      CLAUDE_PLUGIN_ROOT: REPO_ROOT,
      OMC_SESSION_OWNER_PID: String(process.pid),
      ...env,
    },
    encoding: 'utf8',
    timeout: 60_000,
  });
  const streams = `${script} stdout:\n${run.stdout}\n${script} stderr:\n${run.stderr}`;
  if (run.error) throw new Error(`${script} did not start: ${run.error.message}\n${streams}`);
  if (run.status !== 0) throw new Error(`${script} exited with status ${run.status} (signal ${run.signal})\n${streams}`);
  return { stdout: run.stdout, stderr: run.stderr };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'omc-team-leader-hooks-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  previousOwnerPid = process.env.OMC_SESSION_OWNER_PID;
  process.env.OMC_SESSION_OWNER_PID = String(process.pid);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  if (previousOwnerPid === undefined) delete process.env.OMC_SESSION_OWNER_PID;
  else process.env.OMC_SESSION_OWNER_PID = previousOwnerPid;
});

describe('team leader hand-over through the plugin hooks', () => {
  it('scripts/session-end.mjs records the marker that scripts/session-start.mjs consumes after /clear', () => {
    writeTeam(OLD_SESSION);
    const transcriptPath = path.join(dir, 'transcript.jsonl');

    const endHook = runPluginHook('session-end.mjs', {
      session_id: OLD_SESSION,
      transcript_path: transcriptPath,
      cwd: dir,
      permission_mode: 'default',
      hook_event_name: 'SessionEnd',
      reason: 'clear',
    });
    expect(
      fs.existsSync(markerPath()),
      `session-end.mjs stdout:\n${endHook.stdout}\nsession-end.mjs stderr:\n${endHook.stderr}`,
    ).toBe(true);

    runPluginHook('session-start.mjs', {
      session_id: NEW_SESSION,
      transcript_path: transcriptPath,
      cwd: dir,
      hook_event_name: 'SessionStart',
      source: 'clear',
    });
    expect(readConfig().leader_session_id).toBe(NEW_SESSION);
    expect(fs.existsSync(markerPath())).toBe(false);
  });

  it('scripts/session-start.mjs on /resume records OMC_SESSION_OWNER_PID as the leader pid of the teams the session leads', () => {
    writeTeam(OLD_SESSION);

    runPluginHook('session-start.mjs', {
      session_id: OLD_SESSION,
      transcript_path: path.join(dir, 'transcript.jsonl'),
      cwd: dir,
      hook_event_name: 'SessionStart',
      source: 'resume',
    }, { OMC_SESSION_OWNER_PID: String(process.ppid) });
    expect(readConfig().leader_process?.pid).toBe(process.ppid);
    expect(readConfig().state_revision).toBe(2);
  });
});

// The hand-over runs from SessionStart before the workspace check, so a /clear or /resume outside git reaches it too. Each
// SessionStart script runs from a copy in a temporary root with a stub dist/hooks/session-end/index.js. The stub records its
// arguments and whether it got the abandon check, or throws, so the test shows what the script passes to the hand-over, with no build.
const SESSION_START_SCRIPTS = ['scripts', 'template'] as const;
const OUTSIDE_GIT_SESSION = '55555555-5555-4555-8555-555555555551';
// The limit the SessionStart hook runs under (SESSION_START_HOOK_TIMEOUT_MS in scripts/session-start.mjs).
const SESSION_START_LIMIT_MS = 5_000;

interface HandOverCall { directory: string; sessionId: string; source: string; isAbandonedType: string; abandonedAfterLimit: boolean | null }

interface SessionStartOutsideGit {
  status: number | null;
  elapsedMs: number;
  stdout: string;
  stderr: string;
  call: HandOverCall | null;
  project: string;
}

function runSessionStartOutsideGit(
  variant: (typeof SESSION_START_SCRIPTS)[number],
  source: string,
  stubThrows: boolean,
  stubHangs = false,
): SessionStartOutsideGit {
  const tmp = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmp, 'omc-handover-root-'));
  const home = fs.mkdtempSync(path.join(tmp, 'omc-handover-home-'));
  const project = fs.mkdtempSync(path.join(tmp, 'omc-handover-project-'));
  const callPath = path.join(root, 'handover-call.json');
  try {
    const hookPath = variant === 'scripts'
      ? path.join(root, 'scripts', 'session-start.mjs')
      : path.join(root, 'hooks', 'session-start.mjs');
    if (variant === 'scripts') {
      fs.cpSync(path.join(REPO_ROOT, 'scripts'), path.join(root, 'scripts'), { recursive: true });
    } else {
      fs.mkdirSync(path.join(root, 'hooks', 'lib'), { recursive: true });
      fs.cpSync(path.join(REPO_ROOT, 'scripts', 'lib'), path.join(root, 'hooks', 'lib'), { recursive: true });
      fs.copyFileSync(path.join(REPO_ROOT, 'templates', 'hooks', 'session-start.mjs'), hookPath);
    }
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ type: 'module' }));
    fs.mkdirSync(path.join(root, 'dist', 'hooks', 'session-end'), { recursive: true });
    // A hand-over that is still running holds a timer, so the hook has to exit by itself once the hand-over limit passes.
    // The call is written at process exit, so abandonedAfterLimit is what the check returns once the hook is over, after its limit.
    const stubBody = stubHangs
      ? '  setInterval(() => {}, 1_000);\n  await new Promise(() => {});'
      : stubThrows
        ? "  throw new Error('stub hand-over failed');"
        : '';
    fs.writeFileSync(
      path.join(root, 'dist', 'hooks', 'session-end', 'index.js'),
      `import { writeFileSync } from 'node:fs';
export async function rebindSessionOwnedTeamsOnTransition(directory, sessionId, source, isAbandoned) {
  const call = { directory, sessionId, source, isAbandonedType: typeof isAbandoned };
  process.on('exit', () => {
    const abandonedAfterLimit = typeof isAbandoned === 'function' ? isAbandoned() : null;
    writeFileSync(${JSON.stringify(callPath)}, JSON.stringify({ ...call, abandonedAfterLimit }));
  });
${stubBody}
}
`,
    );

    const started = Date.now();
    const run = spawnSync(process.execPath, [hookPath], {
      input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: OUTSIDE_GIT_SESSION, cwd: project, source }),
      cwd: project,
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        USERPROFILE: home,
        CLAUDE_CONFIG_DIR: path.join(home, 'claude'),
        CLAUDE_PLUGIN_ROOT: root,
        OMC_HOME: path.join(home, 'omc'),
        OMC_NOTIFY: '0',
        OMC_HOOK_BACKGROUND_CHILD: '1',
      },
    });
    if (run.error) throw new Error(`session-start did not start: ${run.error.message}`);
    return {
      status: run.status,
      elapsedMs: Date.now() - started,
      stdout: run.stdout,
      stderr: run.stderr,
      call: fs.existsSync(callPath) ? JSON.parse(fs.readFileSync(callPath, 'utf8')) as HandOverCall : null,
      project,
    };
  } finally {
    for (const dirPath of [root, home, project]) {
      fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
    }
  }
}

describe.each(SESSION_START_SCRIPTS)('session start hands a /clear or /resume over outside git (%s)', (variant) => {
  it.each(['clear', 'resume'])('passes the directory, the session id, the source and the abandon check to the hand-over on %s', (source) => {
    const result = runSessionStartOutsideGit(variant, source, false);
    expect(result.status, result.stderr).toBe(0);
    expect(result.call).toEqual({
      directory: result.project,
      sessionId: OUTSIDE_GIT_SESSION,
      source,
      isAbandonedType: 'function',
      abandonedAfterLimit: false,
    });
  }, 120_000);

  it('makes no hand-over call on startup', () => {
    const result = runSessionStartOutsideGit(variant, 'startup', false);
    expect(result.status, result.stderr).toBe(0);
    expect(result.call).toBeNull();
  }, 120_000);

  it('stops waiting for a hand-over that does not finish, prints it on stderr and exits 0', () => {
    const result = runSessionStartOutsideGit(variant, 'clear', false, true);
    expect(result.status, result.stderr).toBe(0);
    expect(result.elapsedMs).toBeLessThan(SESSION_START_LIMIT_MS);
    expect(result.stderr).toContain('[OMC] session-start: team leader hand-over not run: not finished in 2000 ms');
    expect(result.call).toMatchObject({ isAbandonedType: 'function', abandonedAfterLimit: true });
    expect(JSON.parse(result.stdout.trim()).continue).toBe(true);
  }, 120_000);

  it('prints a failed hand-over on stderr, exits 0 and still gives the normal output', () => {
    const result = runSessionStartOutsideGit(variant, 'clear', true);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain('[OMC] session-start: team leader hand-over not run: stub hand-over failed');
    expect(JSON.parse(result.stdout.trim()).continue).toBe(true);
  }, 120_000);
});

describe('team leader transition', () => {
  it('a /clear from a subdirectory of the worktree hands the team over', async () => {
    const subdirectory = path.join(dir, 'packages', 'app');
    fs.mkdirSync(subdirectory, { recursive: true });
    writeTeam(OLD_SESSION);

    recordTeamLeaderTransition(subdirectory, OLD_SESSION, 'clear');
    await expect(rebindSessionOwnedTeamsOnTransition(subdirectory, NEW_SESSION, 'clear')).resolves.toEqual([TEAM]);
    expect(readConfig().leader_session_id).toBe(NEW_SESSION);
    expect(fs.existsSync(markerPath())).toBe(false);
  });

  it('a /resume marker hands the team over', async () => {
    writeTeam(OLD_SESSION);
    recordTeamLeaderTransition(dir, OLD_SESSION, 'resume');
    await expect(rebindSessionOwnedTeamsOnTransition(dir, NEW_SESSION, 'resume')).resolves.toEqual([TEAM]);
    expect(readConfig().leader_session_id).toBe(NEW_SESSION);
  });

  it('saveTeamConfig rejects a leader change on an existing team outside a hand-over', async () => {
    writeTeam(OLD_SESSION);
    const current = { ...readConfig(), leader_session_id: NEW_SESSION } as unknown as Parameters<typeof saveTeamConfig>[0];
    await expect(saveTeamConfig(current, dir, 1)).rejects.toThrow('leader_session_id_immutable');
    expect(readConfig().leader_session_id).toBe(OLD_SESSION);
  });
});
