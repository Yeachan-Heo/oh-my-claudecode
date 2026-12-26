import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';

type SessionStopRow = {
  event: string;
  payload: { sessionId: string; projectPath: string; activeMode?: string; iteration?: number; maxIterations?: number };
};

let tempRoot = '';
let projectRoot = '';
let stateDir = '';
let stateRoot = '';
let transcriptPath = '';
let rowsPath = '';
let enabledConfigDir = '';
let plainConfigDir = '';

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

// Runs the Stop hook of persistent-mode through run.cjs, as the idle notification test does. The configuration comes from
// the config directory given, so a test decides whether session-stop is enabled.
function runStop(sid: string, configDir: string, extraEnv: Record<string, string> = {}): string {
  const inherited: NodeJS.ProcessEnv = { ...process.env };
  for (const key of ['OMC_NOTIFY', 'OMC_NOTIFY_LAST_REPLY', 'OMC_HOOK_CONFIG', 'OMC_CLAUDE_CONFIG_DIR']) delete inherited[key];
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

beforeAll(async () => {
  tempRoot = mkdtempSync(join(tmpdir(), 'omc-session-stop-hook-'));
  projectRoot = join(tempRoot, 'project');
  stateDir = join(tempRoot, 'state');
  rowsPath = join(tempRoot, 'session-stop-rows.jsonl');
  transcriptPath = join(tempRoot, 'transcript.jsonl');
  enabledConfigDir = join(tempRoot, 'config-enabled');
  plainConfigDir = join(tempRoot, 'config-plain');
  mkdirSync(join(tempRoot, 'plugin', 'dist', 'notifications'), { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(enabledConfigDir, { recursive: true });
  mkdirSync(plainConfigDir, { recursive: true });
  writeFileSync(
    join(enabledConfigDir, '.omc-config.json'),
    JSON.stringify({ notifications: { enabled: true, events: { 'session-stop': { enabled: true } } } }),
  );
  writeFileSync(
    join(plainConfigDir, '.omc-config.json'),
    JSON.stringify({ notifications: { enabled: true, events: { 'session-idle': { enabled: true } } } }),
  );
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

  it('sends no session-stop row when OMC_NOTIFY=0, and the hook still blocks', async () => {
    const sid = `session-stop-notify-off-${Date.now()}`;
    writeRalphState(sid);

    const stdout = runStop(sid, enabledConfigDir, { OMC_NOTIFY: '0' });
    expect(JSON.parse(stdout.trim())).toMatchObject({ decision: 'block' });
    await settleWithControl();

    expect(sessionStopRows(sid)).toEqual([]);
  }, 60_000);

  it('sends nothing and writes no mark when session-stop is not enabled, and the hook still blocks', async () => {
    const sid = `session-stop-not-enabled-${Date.now()}`;
    const file = writeRalphState(sid);

    const stdout = runStop(sid, plainConfigDir);
    expect(JSON.parse(stdout.trim())).toMatchObject({ decision: 'block' });
    await settleWithControl();

    expect(sessionStopRows(sid)).toEqual([]);
    const state = readModeState(file);
    expect(state.iteration).toBe(2);
    expect(state).not.toHaveProperty('stop_notified_at');
  }, 60_000);
});
