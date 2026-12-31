import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readProviderState } from '../team/provider-state.js';
import { absPath, TeamPaths, teamStateRoot } from '../team/state-paths.js';

// The provider state hook as a process: it writes the worker's provider-state.json from a Codex hook event.
const SCRIPT = join(import.meta.dirname, '..', '..', 'scripts', 'provider-state-hook.mjs');
const TEAM = 'alpha-team';
const WORKER = 'worker-1';
const ATTEMPT = 'attempt-hook';

let cwd = '';

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'omc-provider-state-hook-'));
  await mkdir(join(teamStateRoot(cwd, TEAM), 'workers', WORKER), { recursive: true });
});

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

/** The worker's environment; a value of undefined removes the variable. The inherited OMC_TEAM_* and OMC_WORKER_* are always removed. */
function teamEnv(overrides: Record<string, string | undefined> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith('OMC_TEAM_') && !key.startsWith('OMC_WORKER_')) env[key] = value;
  }
  const team: Record<string, string | undefined> = {
    OMC_TEAM_WORKER: `${TEAM}/${WORKER}`,
    OMC_TEAM_STATE_ROOT: teamStateRoot(cwd, TEAM),
    OMC_WORKER_LAUNCH_ATTEMPT_ID: ATTEMPT,
    OMC_WORKER_AGENT_TYPE: 'codex',
    ...overrides,
  };
  for (const [key, value] of Object.entries(team)) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function runHook(input: string, env: Record<string, string> = teamEnv()) {
  return spawnSync(process.execPath, [SCRIPT, 'codex'], { input, env, encoding: 'utf8', timeout: 15_000 });
}

function eventInput(hookEventName: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ hook_event_name: hookEventName, session_id: 'session-1', turn_id: 'turn-1', ...extra });
}

const stateFile = () => absPath(cwd, TeamPaths.providerState(TEAM, WORKER));

describe('provider state hook', () => {
  it('writes a waiting permission record under the worker directory that readProviderState accepts', async () => {
    const run = runHook(eventInput('PermissionRequest'));

    expect(run.status).toBe(0);
    expect(run.stdout).toBe('');
    expect(existsSync(stateFile())).toBe(true);
    expect(JSON.parse(readFileSync(stateFile(), 'utf8'))).toMatchObject({
      schema_version: 1,
      provider: 'codex',
      source: 'hook',
      launch_attempt_id: ATTEMPT,
      state: 'waiting',
      reason: 'permission',
      turn_id: 'turn-1',
      session_id: 'session-1',
    });
    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.toMatchObject({
      state: 'waiting',
      reason: 'permission',
    });
  });

  it('keeps a turn the rollout ended idle when a late PostToolUse of that turn follows Stop', async () => {
    const rollout = join(cwd, 'rollout-2026-12-31T18-00-00-session-1.jsonl');
    const startedAt = new Date(Date.now() - 2_000).toISOString();
    const endedAt = new Date(Date.now() - 1_000).toISOString();
    await writeFile(
      rollout,
      [
        JSON.stringify({ timestamp: startedAt, type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } }),
        JSON.stringify({ timestamp: endedAt, type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } }),
      ].join('\n') + '\n',
    );
    const withRollout = { transcript_path: rollout };

    expect(runHook(eventInput('Stop', withRollout)).status).toBe(0);
    expect(runHook(eventInput('PostToolUse', withRollout)).status).toBe(0);

    // The late event overwrites the record, as every event does.
    expect(JSON.parse(readFileSync(stateFile(), 'utf8')).state).toBe('working');
    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.toMatchObject({ state: 'idle' });
  });

  it('leaves the file byte for byte unchanged when an event of another session of the same launch arrives', () => {
    expect(runHook(eventInput('UserPromptSubmit', { session_id: 'session-a' })).status).toBe(0);
    const before = readFileSync(stateFile());

    const run = runHook(eventInput('UserPromptSubmit', { session_id: 'session-b' }));

    expect(run.status).toBe(0);
    expect(readFileSync(stateFile()).equals(before)).toBe(true);
  });

  it('keeps a working record when the SessionStart of a compaction arrives inside the turn', () => {
    expect(runHook(eventInput('UserPromptSubmit')).status).toBe(0);

    expect(runHook(eventInput('SessionStart', { source: 'compact' })).status).toBe(0);

    expect(JSON.parse(readFileSync(stateFile(), 'utf8')).state).toBe('working');
  });

  it('lets a startup, fork or resume SessionStart take an idle file over, but not a working one', () => {
    for (const source of ['startup', 'fork', 'resume']) {
      expect(runHook(eventInput('SessionStart', { session_id: 'session-a', source: 'clear' })).status).toBe(0);
      expect(runHook(eventInput('Stop', { session_id: 'session-a' })).status).toBe(0);
      expect(runHook(eventInput('SessionStart', { session_id: 'session-b', source })).status).toBe(0);
      expect(JSON.parse(readFileSync(stateFile(), 'utf8'))).toMatchObject({ session_id: 'session-b', state: 'idle' });

      expect(runHook(eventInput('UserPromptSubmit', { session_id: 'session-b' })).status).toBe(0);
      const before = readFileSync(stateFile());
      expect(runHook(eventInput('SessionStart', { session_id: 'session-c', source })).status).toBe(0);
      expect(readFileSync(stateFile()).equals(before)).toBe(true);
    }
  });

  it('lets a clear SessionStart take the file over even while the record is working', () => {
    expect(runHook(eventInput('UserPromptSubmit', { session_id: 'session-a' })).status).toBe(0);

    expect(runHook(eventInput('SessionStart', { session_id: 'session-b', source: 'clear' })).status).toBe(0);

    expect(JSON.parse(readFileSync(stateFile(), 'utf8'))).toMatchObject({ session_id: 'session-b', state: 'idle' });
  });

  it('exits 0 with no output and writes nothing without OMC_TEAM_WORKER and with non-JSON input', () => {
    const run = runHook('nie json', teamEnv({ OMC_TEAM_WORKER: undefined }));

    expect(run.status).toBe(0);
    expect(run.stdout).toBe('');
    expect(run.stderr).toBe('');
    expect(existsSync(stateFile())).toBe(false);
  });
});
