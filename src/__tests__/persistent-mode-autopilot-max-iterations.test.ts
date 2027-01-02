import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

interface HookCommand {
  command: string;
  args: string[];
}

interface StopOutput {
  continue?: boolean;
  decision?: string;
  reason?: string;
  systemMessage?: string;
}

interface World {
  root: string;
  projectRoot: string;
  xdg: string;
  stateDir: string;
  transcriptPath: string;
}

let tempRoot = '';
let scriptHook: HookCommand;
let templateHook: HookCommand;
let worldSeq = 0;

beforeAll(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'omc-autopilot-cap-'));
  scriptHook = {
    command: process.execPath,
    args: [join(REPO, 'scripts', 'run.cjs'), join(REPO, 'scripts', 'persistent-mode.mjs')],
  };
  // The template runs from an installed layout, where its shared libraries sit next to it in hooks/lib.
  const hooksDir = join(tempRoot, 'template', 'hooks');
  mkdirSync(hooksDir, { recursive: true });
  copyFileSync(join(REPO, 'templates', 'hooks', 'persistent-mode.mjs'), join(hooksDir, 'persistent-mode.mjs'));
  cpSync(join(REPO, 'scripts', 'lib'), join(hooksDir, 'lib'), { recursive: true });
  templateHook = { command: process.execPath, args: [join(hooksDir, 'persistent-mode.mjs')] };
});

afterAll(() => {
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

// A project and a user config, each written only when the case gives its raw text.
function makeWorld(files: { project?: string; user?: string }): World {
  const root = join(tempRoot, `world-${worldSeq++}`);
  const projectRoot = join(root, 'project');
  const xdg = join(root, 'xdg');
  const stateDir = join(root, 'state');
  mkdirSync(join(projectRoot, '.claude'), { recursive: true });
  mkdirSync(join(xdg, 'claude-omc'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  if (files.project !== undefined) writeFileSync(join(projectRoot, '.claude', 'omc.jsonc'), files.project);
  if (files.user !== undefined) writeFileSync(join(xdg, 'claude-omc', 'config.jsonc'), files.user);
  const transcriptPath = join(root, 'transcript.jsonl');
  writeFileSync(transcriptPath, '');
  return { root, projectRoot, xdg, stateDir, transcriptPath };
}

async function stateRootOf(world: World): Promise<string> {
  const saved = { DISABLE_OMC: process.env.DISABLE_OMC, CLAUDE_PLUGIN_ROOT: process.env.CLAUDE_PLUGIN_ROOT };
  delete process.env.DISABLE_OMC;
  delete process.env.CLAUDE_PLUGIN_ROOT;
  process.env.OMC_STATE_DIR = world.stateDir;
  try {
    return await resolveOmcStateRoot(world.projectRoot);
  } finally {
    delete process.env.OMC_STATE_DIR;
    if (saved.DISABLE_OMC !== undefined) process.env.DISABLE_OMC = saved.DISABLE_OMC;
    if (saved.CLAUDE_PLUGIN_ROOT !== undefined) process.env.CLAUDE_PLUGIN_ROOT = saved.CLAUDE_PLUGIN_ROOT;
  }
}

// An active autopilot run in the given session, in the state layout the hooks read.
async function startAutopilot(world: World, sid: string, projectPath = world.projectRoot): Promise<string> {
  const dir = join(await stateRootOf(world), 'state', 'sessions', sid);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'autopilot-state.json');
  const now = new Date().toISOString();
  writeFileSync(
    file,
    JSON.stringify({
      session_id: sid,
      project_path: projectPath,
      active: true,
      phase: 'execution',
      started_at: now,
      last_checked_at: now,
      updated_at: now,
    }),
  );
  return file;
}

// Another mode's active state for the same session, written where the hooks read it.
async function startMode(world: World, sid: string, fileName: string, state: Record<string, unknown>): Promise<void> {
  const dir = join(await stateRootOf(world), 'state', 'sessions', sid);
  mkdirSync(dir, { recursive: true });
  const now = new Date().toISOString();
  writeFileSync(
    join(dir, fileName),
    JSON.stringify({ session_id: sid, project_path: world.projectRoot, active: true, started_at: now, last_checked_at: now, updated_at: now, ...state }),
  );
}

// One Stop through the real hook, with the configured inputs on stdin. The environment is isolated from the caller's OMC_* settings.
function stop(hook: HookCommand, world: World, sid: string, reentry = false, cwd = world.projectRoot): StopOutput {
  const inherited: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith('OMC_') && key !== 'DISABLE_OMC') inherited[key] = value;
  }
  const out = execFileSync(hook.command, hook.args, {
    input: JSON.stringify({
      cwd,
      session_id: sid,
      stop_hook_active: reentry,
      last_assistant_message: '',
      transcript_path: world.transcriptPath,
    }),
    encoding: 'utf-8',
    env: {
      ...inherited,
      CLAUDE_CONFIG_DIR: join(world.root, 'claude'),
      CLAUDE_PLUGIN_ROOT: join(world.root, 'plugin'),
      HOME: join(world.root, 'home'),
      XDG_CONFIG_HOME: world.xdg,
      APPDATA: world.xdg,
      OMC_STATE_DIR: world.stateDir,
      OMC_JEV_LOG_DIR: join(world.root, 'logs'),
      OMC_JEV_QUIET: '1',
    },
  });
  const lines = out.trim().split('\n').filter(Boolean);
  return JSON.parse(lines[lines.length - 1]) as StopOutput;
}

function expectResumed(output: StopOutput, iteration?: string): void {
  expect(output.decision).toBe('block');
  expect(output.reason).toContain('Autopilot not complete');
  if (iteration === undefined) expect(output.reason).not.toContain('Iteration');
  else expect(output.reason).toContain(iteration);
}

function expectReleased(output: StopOutput, cap: number): void {
  expect(output.decision).toBeUndefined();
  expect(output.continue).toBe(true);
  expect(output.systemMessage).toContain(`autopilot.maxIterations reached (${cap} resumptions)`);
}

function readCount(file: string): number {
  return (JSON.parse(readFileSync(file, 'utf-8')) as { reinforcement_count?: number }).reinforcement_count ?? 0;
}

const HOOKS: Array<[string, () => HookCommand]> = [
  ['scripts/persistent-mode.mjs', () => scriptHook],
  ['templates/hooks/persistent-mode.mjs', () => templateHook],
];

describe.each(HOOKS)('autopilot.maxIterations in the Stop hook: %s', (_label, hook) => {
  const TIMEOUT = 120_000;

  it('without the key every Stop resumes the run, as before', async () => {
    const world = makeWorld({});
    const sid = 'cap-no-key';
    const file = await startAutopilot(world, sid);
    for (let i = 0; i < 3; i++) expectResumed(stop(hook(), world, sid));
    expect(readCount(file)).toBe(3);
  }, TIMEOUT);

  it('with maxIterations 2 the third Stop is released with the cap message, and so is the fourth', async () => {
    const world = makeWorld({ project: '{ "autopilot": { "maxIterations": 2 } }' });
    const sid = 'cap-two';
    const file = await startAutopilot(world, sid);
    expectResumed(stop(hook(), world, sid), 'Iteration 1 of 2');
    expectResumed(stop(hook(), world, sid), 'Iteration 2 of 2');
    expectReleased(stop(hook(), world, sid), 2);
    expectReleased(stop(hook(), world, sid), 2);
    const state = JSON.parse(readFileSync(file, 'utf-8')) as { active?: boolean; phase?: string; reinforcement_count?: number };
    expect(state.reinforcement_count).toBe(2);
    expect(state.active).toBe(true);
    expect(state.phase).toBe('execution');
  }, TIMEOUT);

  it('the last resumption says so in its block; a re-entry Stop after the cap is released without a count', async () => {
    const world = makeWorld({ project: '{ "autopilot": { "maxIterations": 2 } }' });
    const sid = 'cap-reentry-pair';
    const file = await startAutopilot(world, sid);
    const first = stop(hook(), world, sid);
    expectResumed(first, 'Iteration 1 of 2');
    expect(first.systemMessage).toBeUndefined();
    const last = stop(hook(), world, sid);
    expectResumed(last, 'Iteration 2 of 2');
    expect(last.systemMessage).toContain('Last resumption before autopilot.maxIterations (2)');
    const reentry = stop(hook(), world, sid, true);
    expect(reentry.decision).toBeUndefined();
    expect(reentry.continue).toBe(true);
    expect(readCount(file)).toBe(2);
  }, TIMEOUT);

  it('the user config sets the cap when no project file exists', async () => {
    const world = makeWorld({ user: '{ "autopilot": { "maxIterations": 2 } }' });
    const sid = 'cap-user';
    await startAutopilot(world, sid);
    expectResumed(stop(hook(), world, sid), 'Iteration 1 of 2');
    expectResumed(stop(hook(), world, sid), 'Iteration 2 of 2');
    expectReleased(stop(hook(), world, sid), 2);
  }, TIMEOUT);

  it('the project file wins over the user file', async () => {
    const world = makeWorld({
      project: '{ "autopilot": { "maxIterations": 3 } }',
      user: '{ "autopilot": { "maxIterations": 2 } }',
    });
    const sid = 'cap-project-wins';
    const file = await startAutopilot(world, sid);
    expectResumed(stop(hook(), world, sid), 'Iteration 1 of 3');
    expectResumed(stop(hook(), world, sid), 'Iteration 2 of 3');
    expectResumed(stop(hook(), world, sid), 'Iteration 3 of 3');
    expectReleased(stop(hook(), world, sid), 3);
    expect(readCount(file)).toBe(3);
  }, TIMEOUT);

  it('a project value of 20 or more wins over a lower user value, so the built-in cap applies', async () => {
    const world = makeWorld({
      project: '{ "autopilot": { "maxIterations": 50 } }',
      user: '{ "autopilot": { "maxIterations": 2 } }',
    });
    const sid = 'cap-project-fifty';
    await startAutopilot(world, sid);
    for (let i = 0; i < 3; i++) expectResumed(stop(hook(), world, sid));
  }, TIMEOUT);

  it('a value of 20 or more leaves the built-in cap alone', async () => {
    const world = makeWorld({ project: '{ "autopilot": { "maxIterations": 20 } }' });
    const sid = 'cap-twenty';
    await startAutopilot(world, sid);
    for (let i = 0; i < 3; i++) expectResumed(stop(hook(), world, sid));
  }, TIMEOUT);

  it('reads JSONC comments and trailing commas', async () => {
    const world = makeWorld({
      project: '// omc\n{\n  /* run */\n  "autopilot": { "maxIterations": 1, },\n}\n',
    });
    const sid = 'cap-jsonc';
    await startAutopilot(world, sid);
    expectResumed(stop(hook(), world, sid), 'Iteration 1 of 1');
    expectReleased(stop(hook(), world, sid), 1);
  }, TIMEOUT);

  it('values that are not positive integers change nothing', async () => {
    for (const value of ['0', '-1', '2.5', '"3"', 'true']) {
      const world = makeWorld({ project: `{ "autopilot": { "maxIterations": ${value} } }` });
      const sid = `cap-bad-${worldSeq}`;
      await startAutopilot(world, sid);
      for (let i = 0; i < 3; i++) expectResumed(stop(hook(), world, sid));
    }
  }, TIMEOUT);

  it('a project value the hook does not take gives the user file its say', async () => {
    const world = makeWorld({
      project: '{ "autopilot": { "maxIterations": 0 } }',
      user: '{ "autopilot": { "maxIterations": 2 } }',
    });
    const sid = 'cap-bad-project-user-wins';
    await startAutopilot(world, sid);
    expectResumed(stop(hook(), world, sid), 'Iteration 1 of 2');
    expectResumed(stop(hook(), world, sid), 'Iteration 2 of 2');
    expectReleased(stop(hook(), world, sid), 2);
  }, TIMEOUT);

  it('an unreadable project file is skipped, and the user file still applies', async () => {
    const world = makeWorld({
      project: '{ "autopilot": ',
      user: '{ "autopilot": { "maxIterations": 2 } }',
    });
    const sid = 'cap-broken-project';
    await startAutopilot(world, sid);
    expectResumed(stop(hook(), world, sid), 'Iteration 1 of 2');
    expectResumed(stop(hook(), world, sid), 'Iteration 2 of 2');
    expectReleased(stop(hook(), world, sid), 2);
  }, TIMEOUT);

  it('after the cap, an active Ralph of the same session blocks with its own reason', async () => {
    const world = makeWorld({ project: '{ "autopilot": { "maxIterations": 1 } }' });
    const sid = 'cap-then-ralph';
    await startAutopilot(world, sid);
    expectResumed(stop(hook(), world, sid), 'Iteration 1 of 1');
    expectReleased(stop(hook(), world, sid), 1);
    await startMode(world, sid, 'ralph-state.json', { prompt: 'cap test', iteration: 1, max_iterations: 10 });
    const out = stop(hook(), world, sid);
    expect(out.decision).toBe('block');
    expect(out.reason).toContain('RALPH LOOP');
    expect(out.reason).not.toContain('maxIterations reached');
  }, TIMEOUT);

  it('after the cap, an active team run of the same session blocks: the cap releases only autopilot', async () => {
    const world = makeWorld({ project: '{ "autopilot": { "maxIterations": 1 } }' });
    const sid = 'cap-then-team';
    await startAutopilot(world, sid);
    expectResumed(stop(hook(), world, sid), 'Iteration 1 of 1');
    expectReleased(stop(hook(), world, sid), 1);
    await startMode(world, sid, 'team-state.json', { current_phase: 'team-exec' });
    const out = stop(hook(), world, sid);
    expect(out.decision).toBe('block');
    expect(out.reason).toContain('[TEAM - Phase: team-exec]');
    expect(out.reason).not.toContain('maxIterations reached');
  }, TIMEOUT);

  it('the cap message says how to continue and what the resumption count does then', async () => {
    const world = makeWorld({ project: '{ "autopilot": { "maxIterations": 1 } }' });
    const sid = 'cap-message';
    await startAutopilot(world, sid);
    expectResumed(stop(hook(), world, sid), 'Iteration 1 of 1');
    const released = stop(hook(), world, sid);
    expectReleased(released, 1);
    expect(released.systemMessage).toContain('then send the next message in this session');
    expect(released.systemMessage).toContain('within 2 hours of its last resumption');
    expect(released.systemMessage).toContain('/autopilot starts a new run and its resumption count starts at 0');
  }, TIMEOUT);

  it('at the cap last_checked_at is not refreshed, so the state turns stale two hours after its last counted resumption', async () => {
    const world = makeWorld({ project: '{ "autopilot": { "maxIterations": 1 } }' });
    const sid = 'cap-no-heartbeat';
    const file = await startAutopilot(world, sid);
    expectResumed(stop(hook(), world, sid), 'Iteration 1 of 1');
    const lastResumption = new Date(Date.now() - 60 * 60_000).toISOString();
    setAutopilotField(file, { started_at: lastResumption, updated_at: lastResumption, last_checked_at: lastResumption });
    expectReleased(stop(hook(), world, sid), 1);
    expectReleased(stop(hook(), world, sid), 1);
    expect((JSON.parse(readFileSync(file, 'utf-8')) as { last_checked_at?: string }).last_checked_at).toBe(lastResumption);
    const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
    setAutopilotField(file, { started_at: threeHoursAgo, updated_at: threeHoursAgo, last_checked_at: threeHoursAgo });
    const aged = stop(hook(), world, sid);
    expect(aged.decision).toBeUndefined();
    expect(aged.systemMessage ?? '').not.toContain('maxIterations');
  }, TIMEOUT);
});

// The autopilot skill writes paused_at before a pause and null on resume. Merges the given fields into the run's state file.
function setAutopilotField(file: string, fields: Record<string, unknown>): void {
  const state = JSON.parse(readFileSync(file, 'utf-8')) as Record<string, unknown>;
  writeFileSync(file, JSON.stringify({ ...state, ...fields }));
}

function expectPausedRelease(output: StopOutput): void {
  expect(output.decision).toBeUndefined();
  expect(output.continue).toBe(true);
  expect(output.reason).toBeUndefined();
  expect(output.systemMessage ?? '').not.toContain('maxIterations');
}

describe.each(HOOKS)('autopilot paused_at in the Stop hook: %s', (_label, hook) => {
  const TIMEOUT = 120_000;

  it('a parseable paused_at releases the run on every Stop, and the count stands still', async () => {
    const world = makeWorld({});
    const sid = 'pause-releases';
    const file = await startAutopilot(world, sid);
    setAutopilotField(file, { paused_at: new Date().toISOString() });
    for (let i = 0; i < 3; i++) expectPausedRelease(stop(hook(), world, sid));
    expect(readCount(file)).toBe(0);
  }, TIMEOUT);

  it('a pause does not use up maxIterations, and resuming continues the count where it stopped', async () => {
    const world = makeWorld({ project: '{ "autopilot": { "maxIterations": 2 } }' });
    const sid = 'pause-cap';
    const file = await startAutopilot(world, sid);
    expectResumed(stop(hook(), world, sid), 'Iteration 1 of 2');
    setAutopilotField(file, { paused_at: new Date().toISOString() });
    for (let i = 0; i < 3; i++) expectPausedRelease(stop(hook(), world, sid));
    expect(readCount(file)).toBe(1);
    setAutopilotField(file, { paused_at: null });
    expectResumed(stop(hook(), world, sid), 'Iteration 2 of 2');
    expectReleased(stop(hook(), world, sid), 2);
    expect(readCount(file)).toBe(2);
  }, TIMEOUT);

  it('a missing, null, empty or non-date paused_at blocks as before', async () => {
    const world = makeWorld({});
    const sid = 'pause-not-a-pause';
    const file = await startAutopilot(world, sid);
    expectResumed(stop(hook(), world, sid));
    setAutopilotField(file, { paused_at: null });
    expectResumed(stop(hook(), world, sid));
    setAutopilotField(file, { paused_at: 'not a date' });
    expectResumed(stop(hook(), world, sid));
    setAutopilotField(file, { paused_at: '' });
    expectResumed(stop(hook(), world, sid));
    expect(readCount(file)).toBe(4);
  }, TIMEOUT);

  it('a pause leaves an active Ralph of the same session to block', async () => {
    const world = makeWorld({});
    const sid = 'pause-then-ralph';
    const file = await startAutopilot(world, sid);
    setAutopilotField(file, { paused_at: new Date().toISOString() });
    await startMode(world, sid, 'ralph-state.json', { prompt: 'pause test', iteration: 1, max_iterations: 10 });
    const out = stop(hook(), world, sid);
    expect(out.decision).toBe('block');
    expect(out.reason).toContain('RALPH LOOP');
    expect(out.reason).not.toContain('Autopilot not complete');
    expect(readCount(file)).toBe(0);
  }, TIMEOUT);

  it('a pause leaves an active team run of the same session to block', async () => {
    const world = makeWorld({});
    const sid = 'pause-then-team';
    const file = await startAutopilot(world, sid);
    setAutopilotField(file, { paused_at: new Date().toISOString() });
    await startMode(world, sid, 'team-state.json', { current_phase: 'team-exec' });
    const out = stop(hook(), world, sid);
    expect(out.decision).toBe('block');
    expect(out.reason).toContain('[TEAM - Phase: team-exec]');
    expect(out.reason).not.toContain('Autopilot not complete');
    expect(readCount(file)).toBe(0);
  }, TIMEOUT);
});

describe.each(HOOKS)('autopilot.maxIterations read from the project root: %s', (_label, hook) => {
  it('a hook run in a subdirectory reads .claude/omc.jsonc of the repository root', async () => {
    const world = makeWorld({ project: '{ "autopilot": { "maxIterations": 2 } }' });
    execFileSync('git', ['init', '-q'], { cwd: world.projectRoot });
    const subdir = join(world.projectRoot, 'src', 'nested');
    mkdirSync(subdir, { recursive: true });
    const sid = 'cap-subdir-root';
    const file = await startAutopilot(world, sid, subdir);
    expectResumed(stop(hook(), world, sid, false, subdir), 'Iteration 1 of 2');
    expectResumed(stop(hook(), world, sid, false, subdir), 'Iteration 2 of 2');
    expectReleased(stop(hook(), world, sid, false, subdir), 2);
    expect(readCount(file)).toBe(2);
  }, 120_000);
});
