import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readProviderState } from '../team/provider-state.js';
import { absPath, TeamPaths, teamStateRoot } from '../team/state-paths.js';

// The provider state hook as a process: it writes the worker's provider-state.json from a Codex hook event.
const SCRIPT = join(import.meta.dirname, '..', '..', 'scripts', 'provider-state-hook.mjs');
const TEAM = 'alpha-team';
const WORKER = 'worker-1';
const ATTEMPT = 'attempt-hook';

let cwd = '';
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let previousOmcStateDir: string | undefined;

// A directory outside git has its state root under HOME, so HOME is this test's own directory: no record outlives its test.
beforeEach(async () => {
  cwd = realpathSync.native(await mkdtemp(join(tmpdir(), 'omc-provider-state-hook-')));
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  previousOmcStateDir = process.env.OMC_STATE_DIR;
  process.env.HOME = cwd;
  process.env.USERPROFILE = cwd;
  delete process.env.OMC_STATE_DIR;
  await mkdir(join(teamStateRoot(cwd, TEAM), 'workers', WORKER), { recursive: true });
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
  if (previousOmcStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = previousOmcStateDir;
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

function runHook(input: string, env: Record<string, string> = teamEnv(), nodeArgs: string[] = []) {
  return spawnSync(process.execPath, [...nodeArgs, SCRIPT, 'codex'], { input, env, encoding: 'utf8', timeout: 15_000 });
}

function runCursorHook(event: string, input: string, env: Record<string, string>, nodeArgs: string[] = []) {
  return spawnSync(process.execPath, [...nodeArgs, SCRIPT, 'cursor', event], { input, env, encoding: 'utf8', timeout: 15_000 });
}

function cursorInput(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ conversation_id: 'conv-1', ...extra });
}

function eventInput(hookEventName: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ hook_event_name: hookEventName, session_id: 'session-1', turn_id: 'turn-1', ...extra });
}

const stateFile = () => absPath(cwd, TeamPaths.providerState(TEAM, WORKER));

/** A rollout event of turn-1 unless another turn id is given. */
function turnEvent(type: string, payload: Record<string, unknown> = {}): Record<string, unknown> {
  return { timestamp: new Date().toISOString(), type: 'event_msg', payload: { type, turn_id: 'turn-1', ...payload } };
}

async function writeRollout(name: string, events: Record<string, unknown>[]): Promise<string> {
  const path = join(cwd, name);
  await writeFile(path, events.map((event) => JSON.stringify(event)).join('\n') + '\n');
  return path;
}

// Replaces the rename of the hook: on win32 it fails with RENAME_CODE for the first RENAME_FAILURES calls, and every call is logged.
const RENAME_PRELOAD = `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const { RENAME_FAILURES, RENAME_CODE, RENAME_LOG } = process.env;
let failures = Number(RENAME_FAILURES);
const rename = fs.renameSync;
Object.defineProperty(process, 'platform', { value: 'win32' });
fs.renameSync = (from, to) => {
  fs.appendFileSync(RENAME_LOG, 'rename\\n');
  if (failures > 0) {
    failures -= 1;
    throw Object.assign(new Error('rename failed'), { code: RENAME_CODE });
  }
  rename(from, to);
};
syncBuiltinESMExports();
`;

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

  it('lets a resume SessionStart of another session take over a working record whose turn the rollout ended', async () => {
    for (const [index, end] of [
      turnEvent('task_complete', { error: { codex_error_info: 'usage_limit_exceeded' } }),
      turnEvent('turn_aborted', { reason: 'interrupted' }),
    ].entries()) {
      const rollout = await writeRollout(`rollout-2026-12-31T18-00-0${index}-session-a.jsonl`, [turnEvent('task_started'), end]);
      expect(runHook(eventInput('UserPromptSubmit', { session_id: 'session-a', transcript_path: rollout })).status).toBe(0);
      expect(JSON.parse(readFileSync(stateFile(), 'utf8')).state).toBe('working');

      expect(runHook(eventInput('SessionStart', { session_id: 'session-b', source: 'resume' })).status).toBe(0);

      expect(JSON.parse(readFileSync(stateFile(), 'utf8'))).toMatchObject({ session_id: 'session-b', state: 'idle' });
    }
  });

  it('keeps a working record for a resume SessionStart while the rollout shows its turn still running', async () => {
    const rollout = await writeRollout('rollout-2026-12-31T18-00-00-session-a.jsonl', [turnEvent('task_started')]);
    expect(runHook(eventInput('UserPromptSubmit', { session_id: 'session-a', transcript_path: rollout })).status).toBe(0);
    const before = readFileSync(stateFile());

    expect(runHook(eventInput('SessionStart', { session_id: 'session-b', source: 'resume' })).status).toBe(0);

    expect(readFileSync(stateFile()).equals(before)).toBe(true);
  });

  it('lets a prompt of a session take back an idle record that a session started after it took over', () => {
    expect(runHook(eventInput('SessionStart', { session_id: 'session-a', source: 'clear' })).status).toBe(0);
    expect(runHook(eventInput('Stop', { session_id: 'session-a' })).status).toBe(0);
    expect(runHook(eventInput('SessionStart', { session_id: 'session-b', source: 'startup' })).status).toBe(0);
    expect(runHook(eventInput('Stop', { session_id: 'session-b' })).status).toBe(0);

    expect(runHook(eventInput('UserPromptSubmit', { session_id: 'session-a' })).status).toBe(0);

    expect(JSON.parse(readFileSync(stateFile(), 'utf8'))).toMatchObject({ session_id: 'session-a', state: 'working' });
  });

  describe('win32 rename retries', () => {
    async function runOnWin32(renameFailures: number) {
      const preload = join(cwd, 'win32-rename.mjs');
      const log = join(cwd, 'rename.log');
      await writeFile(preload, RENAME_PRELOAD);
      const env = teamEnv({ RENAME_FAILURES: String(renameFailures), RENAME_CODE: 'EPERM', RENAME_LOG: log });
      const run = runHook(eventInput('UserPromptSubmit'), env, ['--import', pathToFileURL(preload).href]);
      const renames = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0;
      return { run, renames };
    }

    it('retries a rename that fails with EPERM and writes the record once it succeeds', async () => {
      const { run, renames } = await runOnWin32(2);

      expect(run.status).toBe(0);
      expect(renames).toBe(3);
      expect(JSON.parse(readFileSync(stateFile(), 'utf8'))).toMatchObject({ state: 'working', turn_id: 'turn-1' });
    });

    it('gives up after the retries on a rename that always fails, exits 0 and leaves no temporary file', async () => {
      const { run, renames } = await runOnWin32(100);

      expect(run.status).toBe(0);
      expect(run.stdout).toBe('');
      expect(renames).toBe(6);
      expect(existsSync(stateFile())).toBe(false);
      const leftovers = (await readdir(join(teamStateRoot(cwd, TEAM), 'workers', WORKER))).filter((name) => name.endsWith('.tmp'));
      expect(leftovers).toEqual([]);
    });
  });
});

describe('provider state hook for cursor', () => {
  const cursorEnv = (overrides: Record<string, string | undefined> = {}) => teamEnv({ OMC_WORKER_AGENT_TYPE: 'cursor', ...overrides });
  const readStateFile = () => JSON.parse(readFileSync(stateFile(), 'utf8'));

  it.each(['beforeSubmitPrompt', 'preToolUse', 'postToolUse', 'postToolUseFailure'])('writes working for %s', (event) => {
    const run = runCursorHook(event, cursorInput(), cursorEnv());

    expect(run.status).toBe(0);
    expect(readStateFile()).toMatchObject({
      schema_version: 1,
      provider: 'cursor',
      source: 'hook',
      launch_attempt_id: ATTEMPT,
      state: 'working',
      session_id: 'conv-1',
    });
    expect(readStateFile().reason).toBeUndefined();
  });

  const stopCases: { name: string; extra: Record<string, unknown>; state: string; reason?: string }[] = [
    { name: 'without status', extra: {}, state: 'idle' },
    { name: 'completed', extra: { status: 'completed' }, state: 'idle' },
    { name: 'aborted', extra: { status: 'aborted' }, state: 'idle', reason: 'interrupted' },
    { name: 'error', extra: { status: 'error' }, state: 'failed', reason: 'provider_error' },
  ];

  it.each(stopCases)('maps stop $name to $state', ({ extra, state, reason }) => {
    const run = runCursorHook('stop', cursorInput(extra), cursorEnv());

    expect(run.status).toBe(0);
    expect(readStateFile().state).toBe(state);
    expect(readStateFile().reason).toBe(reason);
  });

  it('writes a failed record that readProviderState accepts after stop with status error', async () => {
    expect(runCursorHook('stop', cursorInput({ status: 'error' }), cursorEnv()).status).toBe(0);

    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.toMatchObject({ state: 'failed', reason: 'provider_error' });
  });

  it('writes nothing for an event the table does not know', () => {
    expect(runCursorHook('sessionStart', cursorInput(), cursorEnv()).status).toBe(0);

    expect(existsSync(stateFile())).toBe(false);
  });

  it('keeps a working record against an event of another conversation', () => {
    expect(runCursorHook('beforeSubmitPrompt', cursorInput(), cursorEnv()).status).toBe(0);
    const before = readFileSync(stateFile());

    expect(runCursorHook('stop', cursorInput({ conversation_id: 'conv-2', status: 'completed' }), cursorEnv()).status).toBe(0);

    expect(readFileSync(stateFile()).equals(before)).toBe(true);
  });

  it.each([
    { name: 'a byte order mark', prefix: '\uFEFF' },
    { name: 'a byte order mark garbled into latin-1 text', prefix: '\u00ef\u00bb\u00bf' },
  ])('writes working when the input starts with $name', ({ prefix }) => {
    const run = runCursorHook('beforeSubmitPrompt', prefix + cursorInput(), cursorEnv());

    expect(run.status).toBe(0);
    expect(readStateFile()).toMatchObject({ state: 'working', session_id: 'conv-1' });
  });

  it.each(['completed', 'error'])('lets a prompt of another conversation take over after a stop with status %s', (status) => {
    expect(runCursorHook('beforeSubmitPrompt', cursorInput(), cursorEnv()).status).toBe(0);
    expect(runCursorHook('stop', cursorInput({ status }), cursorEnv()).status).toBe(0);

    expect(runCursorHook('beforeSubmitPrompt', cursorInput({ conversation_id: 'conv-2' }), cursorEnv()).status).toBe(0);

    expect(readStateFile()).toMatchObject({ state: 'working', session_id: 'conv-2' });
  });

  it('keeps the working record byte for byte against a prompt of another conversation', () => {
    expect(runCursorHook('beforeSubmitPrompt', cursorInput(), cursorEnv()).status).toBe(0);
    const before = readFileSync(stateFile());

    expect(runCursorHook('beforeSubmitPrompt', cursorInput({ conversation_id: 'conv-2' }), cursorEnv()).status).toBe(0);

    expect(readFileSync(stateFile()).equals(before)).toBe(true);
  });

  it('accepts an event of a conversation over a record that has no session_id', async () => {
    const record = {
      schema_version: 1,
      provider: 'cursor',
      source: 'hook',
      launch_attempt_id: ATTEMPT,
      state: 'working',
      updated_at: new Date().toISOString(),
    };
    await writeFile(stateFile(), `${JSON.stringify(record)}\n`);

    expect(runCursorHook('stop', cursorInput({ status: 'completed' }), cursorEnv()).status).toBe(0);

    expect(readStateFile()).toMatchObject({ state: 'idle', session_id: 'conv-1' });
  });

  it('accepts an event without conversation_id, since nested-session protection cannot apply to it', () => {
    expect(runCursorHook('beforeSubmitPrompt', cursorInput(), cursorEnv()).status).toBe(0);

    expect(runCursorHook('stop', JSON.stringify({ status: 'completed' }), cursorEnv()).status).toBe(0);

    expect(readStateFile()).toMatchObject({ state: 'idle' });
    expect(readStateFile().session_id).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')('leaves the answer to the shell of the command outside win32', () => {
    const run = runCursorHook('beforeSubmitPrompt', cursorInput(), cursorEnv());

    expect(run.status).toBe(0);
    expect(run.stdout).toBe('');
  });

  describe('on win32', () => {
    // Runs the hook as a win32 process with a rename that never fails, so the record is written as on Windows.
    async function runOnWin32(event: string, input: string, env: Record<string, string> = cursorEnv()) {
      const preload = join(cwd, 'win32-cursor.mjs');
      await writeFile(preload, RENAME_PRELOAD);
      const extra = { RENAME_FAILURES: '0', RENAME_CODE: 'EPERM', RENAME_LOG: join(cwd, 'rename.log') };
      return runCursorHook(event, input, { ...env, ...extra }, ['--import', pathToFileURL(preload).href]);
    }

    it('answers beforeSubmitPrompt with continue and writes the working record', async () => {
      const run = await runOnWin32('beforeSubmitPrompt', cursorInput());

      expect(run.status).toBe(0);
      expect(run.stdout).toBe('{"continue":true}');
      expect(readStateFile().state).toBe('working');
    });

    it('answers every other event with an empty object', async () => {
      const run = await runOnWin32('stop', cursorInput({ status: 'completed' }));

      expect(run.status).toBe(0);
      expect(run.stdout).toBe('{}');
      expect(readStateFile().state).toBe('idle');
    });

    it('answers without team variables and writes no file', async () => {
      const env = cursorEnv({
        OMC_TEAM_WORKER: undefined,
        OMC_TEAM_STATE_ROOT: undefined,
        OMC_WORKER_LAUNCH_ATTEMPT_ID: undefined,
        OMC_WORKER_AGENT_TYPE: undefined,
      });

      const run = await runOnWin32('beforeSubmitPrompt', cursorInput(), env);

      expect(run.status).toBe(0);
      expect(run.stdout).toBe('{"continue":true}');
      expect(run.stderr).toBe('');
      expect(existsSync(stateFile())).toBe(false);
    });

    it('answers after the input is not JSON', async () => {
      const run = await runOnWin32('beforeSubmitPrompt', 'nie json');

      expect(run.status).toBe(0);
      expect(run.stdout).toBe('{"continue":true}');
      expect(existsSync(stateFile())).toBe(false);
    });
  });
});
