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

function readConfig(): { leader_session_id?: string; state_revision: number } {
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
function runPluginHook(script: string, payload: Record<string, unknown>): PluginHookRun {
  const run = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', script)], {
    input: JSON.stringify(payload),
    cwd: dir,
    env: {
      ...process.env,
      CLAUDE_PLUGIN_ROOT: REPO_ROOT,
      OMC_SESSION_OWNER_PID: String(process.pid),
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
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omc-team-leader-hooks-'));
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
});

describe('team leader transition', () => {
  it('a /clear from a subdirectory of the worktree hands the team over', async () => {
    execFileSync('git', ['init', '-q'], { cwd: dir });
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
