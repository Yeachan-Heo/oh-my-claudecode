import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { coordinatorEventsPath } from '../../../scripts/lib/coordinator-events.mjs';

// The hook side of the coordinator: scripts/coordinator-gate.mjs (settings-file hooks) and the Stop and session end
// writers in scripts/persistent-mode.mjs and scripts/session-end.mjs. Each runs as a real process, as Claude Code runs it.
const ROOT = process.cwd();
const GATE = join(ROOT, 'scripts', 'coordinator-gate.mjs');
const PERSISTENT = join(ROOT, 'scripts', 'persistent-mode.mjs');
const SESSION_END = join(ROOT, 'scripts', 'session-end.mjs');

let tmp: string;
let home: string;
let project: string;
let stateDir: string;

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'coordinator-hooks-'));
  process.env.OMC_HOME = join(tmp, 'omc-home'); // the test reads the same event files the hooks write
  home = join(tmp, 'home');
  project = join(tmp, 'project');
  stateDir = join(tmp, 'state');
  for (const dir of [join(home, '.claude'), project, stateDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, '.claude', '.claude.json'), JSON.stringify({ projects: {} }));
});

afterAll(() => {
  delete process.env.OMC_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

function hookEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '',
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
    OMC_STATE_DIR: stateDir,
    OMC_HOME: join(tmp, 'omc-home'),
    OMC_JEV_LOG_DIR: join(tmp, 'logs'),
    OMC_JEV_QUIET: '1',
    ...extra,
  };
}

function eventsOf(key: string): Array<Record<string, unknown>> {
  const path = coordinatorEventsPath(key);
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('coordinator gate hooks (settings-file hooks)', () => {
  it('register writes session_registered with the session id and the working directory', () => {
    const key = 'hook-register-key';
    const result = spawnSync(process.execPath, [GATE, 'register'], {
      input: JSON.stringify({ session_id: 'sess-reg', cwd: project, hook_event_name: 'SessionStart' }),
      env: hookEnv({ OMC_COORDINATOR_SESSION_KEY: key }),
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    expect(eventsOf(key)).toEqual([expect.objectContaining({ type: 'session_registered', session_id: 'sess-reg', cwd: project })]);
  });

  it('stop-failure writes turn_failed with the error of the failed turn', () => {
    const key = 'hook-failure-key';
    const result = spawnSync(process.execPath, [GATE, 'stop-failure'], {
      input: JSON.stringify({ session_id: 'sess-fail', hook_event_name: 'StopFailure', error: 'rate_limit', error_details: 'quota' }),
      env: hookEnv({ OMC_COORDINATOR_SESSION_KEY: key }),
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    expect(eventsOf(key)).toEqual([expect.objectContaining({ type: 'turn_failed', session_id: 'sess-fail', error: 'rate_limit', detail: 'quota' })]);
  });

  it('empty input, a bad mode and no session key all exit 0 and write nothing', () => {
    const empty = spawnSync(process.execPath, [GATE, 'register'], { input: '', env: hookEnv({ OMC_COORDINATOR_SESSION_KEY: 'hook-empty-key' }), encoding: 'utf8' });
    expect(empty.status).toBe(0);
    const noKey = spawnSync(process.execPath, [GATE, 'register'], { input: JSON.stringify({ session_id: 'x' }), env: hookEnv(), encoding: 'utf8' });
    expect(noKey.status).toBe(0);
    const badMode = spawnSync(process.execPath, [GATE, 'nonsense'], { input: JSON.stringify({ session_id: 'x' }), env: hookEnv({ OMC_COORDINATOR_SESSION_KEY: 'hook-badmode-key' }), encoding: 'utf8' });
    expect(badMode.status).toBe(0);
    expect(eventsOf('hook-empty-key')).toEqual([]);
    expect(eventsOf('hook-badmode-key')).toEqual([]);
    expect(eventsOf('x')).toEqual([]);
  });
});

describe('Stop and session end writers', () => {
  const stopInput = (sessionId: string, extra: Record<string, unknown> = {}) => JSON.stringify({
    hook_event_name: 'Stop', cwd: project, session_id: sessionId, stop_hook_active: false, last_assistant_message: 'the report is written', ...extra,
  });

  it('a Stop with no blocking decision writes turn_completed with the last assistant message', () => {
    const key = 'turn-key-1';
    spawnSync(process.execPath, [PERSISTENT], { input: stopInput('sess-turn', {}), env: hookEnv({ OMC_COORDINATOR_SESSION_KEY: key }), encoding: 'utf8', timeout: 120_000 });
    expect(eventsOf(key)).toEqual([expect.objectContaining({ type: 'turn_completed', session_id: 'sess-turn', last_assistant_message: 'the report is written' })]);
  });

  it('a Stop while ralph is active is blocked and writes no turn_completed', () => {
    const key = 'turn-key-ralph';
    const sessionId = 'sess-ralph';
    // With OMC_STATE_DIR set, a directory outside git keeps its state under <OMC_STATE_DIR>/non-git/state.
    const dir = join(stateDir, 'non-git', 'state', 'sessions', sessionId);
    mkdirSync(dir, { recursive: true });
    const now = new Date().toISOString();
    writeFileSync(join(dir, 'ralph-state.json'), JSON.stringify({ active: true, session_id: sessionId, project_path: project, started_at: now, last_checked_at: now, iteration: 1, max_iterations: 10 }));
    const result = spawnSync(process.execPath, [PERSISTENT], { input: stopInput(sessionId), env: hookEnv({ OMC_COORDINATOR_SESSION_KEY: key }), encoding: 'utf8', timeout: 120_000 });
    expect(result.stdout).toContain('"decision":"block"');
    expect(eventsOf(key)).toEqual([]);
  });

  it('without a coordinator key and without coordinator.enabled, the Stop writes no log file', () => {
    const sessionId = 'sess-plain';
    const result = spawnSync(process.execPath, [PERSISTENT], { input: stopInput(sessionId), env: hookEnv(), encoding: 'utf8', timeout: 120_000 });
    expect(result.status).toBe(0);
    expect(existsSync(coordinatorEventsPath(sessionId))).toBe(false);
  });

  it('a Stop re-entered with stop_hook_active is released and still records the turn', () => {
    const key = 'turn-key-reentry';
    spawnSync(process.execPath, [PERSISTENT], { input: stopInput('sess-reentry', { stop_hook_active: true }), env: hookEnv({ OMC_COORDINATOR_SESSION_KEY: key }), encoding: 'utf8', timeout: 120_000 });
    expect(eventsOf(key)).toEqual([expect.objectContaining({ type: 'turn_completed', session_id: 'sess-reentry' })]);
  });

  it('a headless claude that inherits the key (another session id, never registered) writes no turn_completed', () => {
    const key = 'turn-key-child';
    spawnSync(process.execPath, [GATE, 'register'], { input: JSON.stringify({ session_id: 'sess-parent', cwd: project, hook_event_name: 'SessionStart' }), env: hookEnv({ OMC_COORDINATOR_SESSION_KEY: key }), encoding: 'utf8' });
    spawnSync(process.execPath, [PERSISTENT], { input: stopInput('sess-child'), env: hookEnv({ OMC_COORDINATOR_SESSION_KEY: key }), encoding: 'utf8', timeout: 120_000 });
    expect(eventsOf(key).map((event) => event.type)).toEqual(['session_registered']);
    spawnSync(process.execPath, [PERSISTENT], { input: stopInput('sess-parent'), env: hookEnv({ OMC_COORDINATOR_SESSION_KEY: key }), encoding: 'utf8', timeout: 120_000 });
    // The turn row carries the working directory of the session, for the artifact reader.
    expect(eventsOf(key).at(-1)).toEqual(expect.objectContaining({ type: 'turn_completed', session_id: 'sess-parent', cwd: project }));
  }, 240_000);

  it('a session end writes session_ended for the same key', () => {
    const key = 'end-key-1';
    spawnSync(process.execPath, [SESSION_END], { input: JSON.stringify({ hook_event_name: 'SessionEnd', session_id: 'sess-end', cwd: project, reason: 'other' }), env: hookEnv({ OMC_COORDINATOR_SESSION_KEY: key }), encoding: 'utf8', timeout: 120_000 });
    expect(eventsOf(key)).toEqual([expect.objectContaining({ type: 'session_ended', session_id: 'sess-end' })]);
  });
});

// A plain host session (no key in its environment) is recorded only when coordinator.enabled is on AND the registry holds its session_id.
describe('plain sessions recorded through the registry', () => {
  const configFile = () => join(home, '.claude', '.omc-config.json');
  const registryFile = () => join(tmp, 'omc-home', 'state', 'coordinator', 'sessions.json');
  const register = (sessionId: string) => {
    mkdirSync(join(tmp, 'omc-home', 'state', 'coordinator'), { recursive: true });
    const now = new Date().toISOString();
    writeFileSync(registryFile(), JSON.stringify({ version: 1, sessions: [{ key: sessionId, id: null, sessionId, settingsPath: null, cwd: project, idempotencyKey: null, name: sessionId, profile: null, registered: true, forked: false, createdAt: now, updatedAt: now }] }));
  };
  const setEnabled = (enabled: boolean) => writeFileSync(configFile(), JSON.stringify({ coordinator: { enabled } }));
  const stopFor = (sessionId: string, extra: Record<string, unknown> = {}) => spawnSync(process.execPath, [PERSISTENT], {
    input: JSON.stringify({ hook_event_name: 'Stop', cwd: project, session_id: sessionId, stop_hook_active: false, last_assistant_message: 'ready', ...extra }),
    env: hookEnv(),
    encoding: 'utf8',
    timeout: 120_000,
  });

  afterAll(() => {
    rmSync(configFile(), { force: true });
    rmSync(registryFile(), { force: true });
  });

  it('enabled and registered: Stop writes turn_completed and SessionEnd writes session_ended under the session_id', () => {
    setEnabled(true);
    register('sess-reg-on');
    stopFor('sess-reg-on');
    expect(eventsOf('sess-reg-on')).toEqual([expect.objectContaining({ type: 'turn_completed', session_id: 'sess-reg-on' })]);
    spawnSync(process.execPath, [SESSION_END], { input: JSON.stringify({ hook_event_name: 'SessionEnd', session_id: 'sess-reg-on', cwd: project, reason: 'other' }), env: hookEnv(), encoding: 'utf8', timeout: 120_000 });
    expect(eventsOf('sess-reg-on').at(-1)).toEqual(expect.objectContaining({ type: 'session_ended' }));
  });

  it('enabled but not registered: no log file is written', () => {
    setEnabled(true);
    stopFor('sess-enabled-only');
    expect(existsSync(coordinatorEventsPath('sess-enabled-only'))).toBe(false);
  });

  it('registered but not enabled: no log file is written', () => {
    setEnabled(false);
    register('sess-reg-off');
    stopFor('sess-reg-off');
    expect(existsSync(coordinatorEventsPath('sess-reg-off'))).toBe(false);
  });

  it('the last assistant message is bounded to TURN_TEXT_MAX_CHARS and masked', () => {
    setEnabled(true);
    register('sess-reg-text');
    stopFor('sess-reg-text', { last_assistant_message: `ghp_abcdefghijklmnop123 ${'a'.repeat(20_000)}` });
    const [row] = eventsOf('sess-reg-text') as Array<{ last_assistant_message: string }>;
    expect(row.last_assistant_message.length).toBeLessThanOrEqual(16_000);
    expect(row.last_assistant_message).not.toContain('ghp_abcdefghijklmnop');
  });
});
