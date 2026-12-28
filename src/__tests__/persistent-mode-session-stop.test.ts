import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';

type SessionStopRow = {
  event: string;
  payload: {
    sessionId: string;
    projectPath: string;
    profileName?: string;
    activeMode?: string;
    iteration?: number;
    maxIterations?: number;
  };
};

let tempRoot = '';
let projectRoot = '';
let stateDir = '';
let stateRoot = '';
let transcriptPath = '';
let rowsPath = '';
let enabledConfigDir = '';

// Variables that change which section notify() reads; each test sets the ones it needs.
const CLEARED_ENV = [
  'OMC_NOTIFY',
  'OMC_NOTIFY_LAST_REPLY',
  'OMC_NOTIFY_PROFILE',
  'OMC_PRESENCE_PROFILE_ACTIVE',
  'OMC_PRESENCE_PROFILE_AWAY',
  'OMC_HOOK_CONFIG',
  'OMC_CLAUDE_CONFIG_DIR',
];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// The Stop hook sends session-stop through a detached child that calls notify(); this stand-in appends each call to a file.
function sessionStopRows(sid: string): SessionStopRow[] {
  if (!existsSync(rowsPath)) return [];
  return readFileSync(rowsPath, 'utf-8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as SessionStopRow)
    .filter((row) => row.payload.sessionId === sid);
}

async function waitForRows(sid: string, count: number): Promise<SessionStopRow[]> {
  const deadline = Date.now() + 10_000;
  while (sessionStopRows(sid).length < count && Date.now() < deadline) await sleep(25);
  return sessionStopRows(sid);
}

function writeModeState(sid: string, fileName: string, state: Record<string, unknown>): string {
  const dir = join(stateRoot, 'state', 'sessions', sid);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, fileName);
  writeFileSync(file, JSON.stringify({ session_id: sid, project_path: projectRoot, ...state }));
  return file;
}

function writeRalphState(sid: string): string {
  const now = new Date().toISOString();
  return writeModeState(sid, 'ralph-state.json', {
    active: true,
    prompt: 'session-stop test',
    iteration: 1,
    max_iterations: 10,
    started_at: now,
    updated_at: now,
  });
}

function readModeState(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, 'utf-8')) as Record<string, unknown>;
}

// A config directory with the given JSON files, so a test decides what the notification configuration says.
function writeConfigDir(name: string, files: Record<string, unknown>): string {
  const dir = join(tempRoot, name);
  mkdirSync(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) writeFileSync(join(dir, file), JSON.stringify(content));
  return dir;
}

// Runs the Stop hook of persistent-mode through run.cjs, as the idle notification test does.
function runStop(sid: string, configDir: string, extraEnv: Record<string, string> = {}): string {
  const inherited: NodeJS.ProcessEnv = { ...process.env };
  for (const key of CLEARED_ENV) delete inherited[key];
  return execFileSync(
    process.execPath,
    [join(process.cwd(), 'scripts', 'run.cjs'), join(process.cwd(), 'scripts', 'persistent-mode.mjs')],
    {
      input: JSON.stringify({
        cwd: projectRoot,
        session_id: sid,
        stop_hook_active: false,
        last_assistant_message: '',
        transcript_path: transcriptPath,
      }),
      encoding: 'utf-8',
      env: {
        ...inherited,
        CLAUDE_CONFIG_DIR: configDir,
        CLAUDE_PLUGIN_ROOT: join(tempRoot, 'plugin'),
        HOME: join(tempRoot, 'home'),
        OMC_STATE_DIR: stateDir,
        OMC_JEV_LOG_DIR: join(tempRoot, 'logs'),
        OMC_JEV_QUIET: '1',
        SESSION_STOP_ROWS_PATH: rowsPath,
        ...extraEnv,
      },
    },
  );
}

// Control: a Stop of another ralph run that does send. Its row shows that the detached children of the earlier Stops have had
// time to run, so a session with no row really has none.
async function settleWithControl(): Promise<void> {
  const control = `session-stop-control-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  writeRalphState(control);
  runStop(control, enabledConfigDir);
  expect(await waitForRows(control, 1)).toHaveLength(1);
}

const ENABLED_SECTION = { notifications: { enabled: true, events: { 'session-stop': { enabled: true } } } };
const ENABLED_PROFILE = { enabled: true, events: { 'session-stop': { enabled: true } } };

// Each case: the notification files, the variables that set the selection, and why it must not send.
const NOT_SENT: Array<{ key: string; name: string; files: Record<string, unknown>; env?: Record<string, string> }> = [
  {
    key: 'section-disabled',
    name: 'the section is disabled although the event is enabled in it',
    files: { '.omc-config.json': { notifications: { enabled: false, events: { 'session-stop': { enabled: true } } } } },
  },
  {
    key: 'hook-override',
    name: 'the hook file overrides the event to false',
    files: {
      '.omc-config.json': ENABLED_SECTION,
      'omc_config.hook.json': { version: 1, enabled: true, events: { 'session-stop': { enabled: false } } },
    },
  },
  {
    key: 'profile-not-selected',
    name: 'the event is enabled only in a profile that is not selected',
    files: { '.omc-config.json': { notifications: { enabled: true }, notificationProfiles: { work: ENABLED_PROFILE, tel: { enabled: true } } } },
    env: { OMC_NOTIFY_PROFILE: 'tel' },
  },
  {
    key: 'notify-off',
    name: 'OMC_NOTIFY is 0',
    files: { '.omc-config.json': ENABLED_SECTION },
    env: { OMC_NOTIFY: '0' },
  },
  {
    key: 'strange-shapes',
    name: 'the config has values of the wrong shape, which must not throw',
    files: {
      '.omc-config.json': { notifications: { enabled: true, events: ['session-stop'] }, notificationProfiles: 'work' },
      'omc_config.hook.json': ['session-stop'],
    },
  },
];

beforeAll(async () => {
  tempRoot = mkdtempSync(join(tmpdir(), 'omc-session-stop-hook-'));
  projectRoot = join(tempRoot, 'project');
  stateDir = join(tempRoot, 'state');
  rowsPath = join(tempRoot, 'session-stop-rows.jsonl');
  transcriptPath = join(tempRoot, 'transcript.jsonl');
  mkdirSync(join(tempRoot, 'plugin', 'dist', 'notifications'), { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  enabledConfigDir = writeConfigDir('config-enabled', { '.omc-config.json': ENABLED_SECTION });
  writeFileSync(
    join(tempRoot, 'plugin', 'dist', 'notifications', 'index.js'),
    `import { appendFileSync } from 'node:fs';\n` +
      `export async function notify(event, payload) {\n` +
      `  appendFileSync(process.env.SESSION_STOP_ROWS_PATH, JSON.stringify({ event, payload }) + '\\n');\n` +
      `}\n`,
  );
  writeFileSync(
    transcriptPath,
    JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { content: [{ type: 'text', text: 'Still working.' }] } }) + '\n',
  );
  process.env.OMC_STATE_DIR = stateDir;
  try {
    stateRoot = await resolveOmcStateRoot(projectRoot);
  } finally {
    delete process.env.OMC_STATE_DIR;
  }
});

afterAll(() => {
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

describe('persistent-mode Stop sends session-stop for ralph and autopilot', () => {
  it('sends one session-stop row for the first Stop of a ralph run and stores the mark', async () => {
    const sid = `session-stop-ralph-first-${Date.now()}`;
    const file = writeRalphState(sid);

    const stdout = runStop(sid, enabledConfigDir);
    expect(JSON.parse(stdout.trim())).toMatchObject({ decision: 'block' });

    const rows = await waitForRows(sid, 1);
    expect(rows).toEqual([
      {
        event: 'session-stop',
        payload: expect.objectContaining({ sessionId: sid, projectPath: projectRoot, activeMode: 'ralph', iteration: 2, maxIterations: 10 }),
      },
    ]);
    const state = readModeState(file);
    expect(state.iteration).toBe(2);
    expect(typeof state.stop_notified_at).toBe('string');
  }, 60_000);

  it('adds no row on a second Stop of the same ralph run and keeps the mark', async () => {
    const sid = `session-stop-ralph-second-${Date.now()}`;
    const file = writeRalphState(sid);
    runStop(sid, enabledConfigDir);
    expect(await waitForRows(sid, 1)).toHaveLength(1);
    const mark = readModeState(file).stop_notified_at;

    expect(JSON.parse(runStop(sid, enabledConfigDir).trim())).toMatchObject({ decision: 'block' });
    await settleWithControl();

    expect(sessionStopRows(sid)).toHaveLength(1);
    const state = readModeState(file);
    expect(state.iteration).toBe(3);
    expect(state.stop_notified_at).toBe(mark);
  }, 60_000);

  it('sends autopilot outside the complete phase at iteration 1 of 20', async () => {
    const sid = `session-stop-autopilot-${Date.now()}`;
    const now = new Date().toISOString();
    const file = writeModeState(sid, 'autopilot-state.json', {
      active: true,
      phase: 'execution',
      started_at: now,
      updated_at: now,
    });

    expect(JSON.parse(runStop(sid, enabledConfigDir).trim())).toMatchObject({ decision: 'block' });

    const rows = await waitForRows(sid, 1);
    expect(rows).toEqual([
      {
        event: 'session-stop',
        payload: expect.objectContaining({ sessionId: sid, activeMode: 'autopilot', iteration: 1, maxIterations: 20 }),
      },
    ]);
    expect(readModeState(file).reinforcement_count).toBe(1);
  }, 60_000);

  it('sends autopilot again when its mark is older than the start of the run', async () => {
    const sid = `session-stop-autopilot-stale-${Date.now()}`;
    const started = new Date().toISOString();
    const staleMark = new Date(Date.now() - 60_000).toISOString();
    const file = writeModeState(sid, 'autopilot-state.json', {
      active: true,
      phase: 'execution',
      started_at: started,
      updated_at: started,
      stop_notified_at: staleMark,
    });

    runStop(sid, enabledConfigDir);

    const rows = await waitForRows(sid, 1);
    expect(rows).toEqual([
      {
        event: 'session-stop',
        payload: expect.objectContaining({ sessionId: sid, activeMode: 'autopilot', iteration: 1, maxIterations: 20 }),
      },
    ]);
    expect(readModeState(file).stop_notified_at).not.toBe(staleMark);
  }, 60_000);

  it('sends for the profile named by OMC_NOTIFY_PROFILE when only that profile enables the event', async () => {
    const sid = `session-stop-profile-${Date.now()}`;
    const profileDir = writeConfigDir('config-profile', {
      '.omc-config.json': { notifications: { enabled: true }, notificationProfiles: { work: ENABLED_PROFILE } },
    });
    const file = writeRalphState(sid);

    expect(JSON.parse(runStop(sid, profileDir, { OMC_NOTIFY_PROFILE: 'work' }).trim())).toMatchObject({ decision: 'block' });

    const rows = await waitForRows(sid, 1);
    expect(rows).toEqual([
      {
        event: 'session-stop',
        payload: expect.objectContaining({ sessionId: sid, activeMode: 'ralph', iteration: 2, maxIterations: 10, profileName: 'work' }),
      },
    ]);
    expect(typeof readModeState(file).stop_notified_at).toBe('string');
  }, 60_000);

  it('sends nothing and writes no mark in each case where notify() would not send, and the hook still blocks', async () => {
    const sessions: Array<{ name: string; sid: string; file: string }> = [];
    for (const c of NOT_SENT) {
      const dir = writeConfigDir(`config-${c.key}`, c.files);
      const sid = `session-stop-off-${c.key}-${Date.now()}`;
      const file = writeRalphState(sid);

      const stdout = runStop(sid, dir, c.env ?? {});
      expect(JSON.parse(stdout.trim()), c.name).toMatchObject({ decision: 'block' });
      expect(readModeState(file).iteration, c.name).toBe(2);
      expect(readModeState(file), c.name).not.toHaveProperty('stop_notified_at');
      sessions.push({ name: c.name, sid, file });
    }

    // One control for all cases: it runs after them, so a row from any of their detached children would show up before it is checked.
    await settleWithControl();

    for (const s of sessions) expect(sessionStopRows(s.sid), s.name).toEqual([]);
  }, 120_000);
});
