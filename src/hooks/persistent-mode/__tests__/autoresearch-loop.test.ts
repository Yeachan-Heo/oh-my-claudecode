import { afterAll, afterEach, beforeAll, describe, it, expect, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { provisionStandaloneStateLockBridge } from '../../../installer/index.js';
import { resolveSessionStatePaths } from '../../../lib/worktree-paths.js';
import { copyHookLibDir } from '../../../__tests__/helpers/hook-lib.js';

const root = process.cwd();
const sessionId = 'autoresearch-loop';
const LOOP_ON = { OMC_AUTORESEARCH_LOOP: '1' };
const STARTED_AT = new Date(Date.now() - 60_000).toISOString();
const SLOW_TEST_MS = 60_000;

async function initRepo(): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), 'omc-autoresearch-loop-'));
  execFileSync('git', ['init'], { cwd, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd, stdio: 'ignore' });
  await writeFile(join(cwd, 'README.md'), 'hello\n', 'utf-8');
  await writeFile(join(cwd, '.omc-workspace'), '', 'utf-8');
  execFileSync('git', ['add', 'README.md'], { cwd, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd, stdio: 'ignore' });
  return cwd;
}

describe.each(['plugin', 'template'])('autoresearch continuous loop (%s)', (entry) => {
  let repo: string;
  let args: string[];

  const counterPath = () => join(dirname(resolveSessionStatePaths('autoresearch', sessionId, repo).sessionScoped), 'autoresearch-loop.json');
  const readCounter = () => JSON.parse(readFileSync(counterPath(), 'utf8')) as Record<string, unknown>;
  const loopCounterFiles = () => (readdirSync(repo, { recursive: true }) as string[]).filter((name) => name.endsWith('autoresearch-loop.json'));

  beforeAll(async () => {
    vi.stubEnv('OMC_STATE_DIR', undefined);
    repo = await initRepo();
    if (entry === 'template') {
      const hooks = join(repo, 'installed-hooks');
      await cp(join(root, 'templates/hooks'), hooks, { recursive: true });
      copyHookLibDir(join(hooks, 'lib'));
      provisionStandaloneStateLockBridge(root, join(hooks, 'lib/state-lock.mjs'));
      args = [join(hooks, 'persistent-mode.mjs')];
    } else {
      args = [join(root, 'scripts/persistent-mode.mjs')];
    }
  });
  afterEach(async () => {
    await rm(join(repo, '.omc'), { recursive: true, force: true });
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await rm(repo, { recursive: true, force: true });
  });

  /** One Stop of the hook. The environment is built from scratch, so only `env` sets the loop switch. */
  function run(context: Record<string, unknown>, env: Record<string, string> = {}) {
    const stdout = execFileSync(process.execPath, args, {
      cwd: repo,
      input: JSON.stringify({ hook_event_name: 'Stop', cwd: repo, session_id: sessionId, stop_hook_active: false, ...context }),
      env: {
        PATH: process.env.PATH,
        HOME: repo,
        USERPROFILE: repo,
        CLAUDE_PLUGIN_ROOT: entry === 'plugin' ? root : undefined,
        ...env,
      },
      encoding: 'utf8',
    });
    const lines = stdout.trim().split('\n');
    const output = JSON.parse(lines[lines.length - 1]) as Record<string, unknown>;
    return { shouldBlock: output.decision === 'block', reason: String(output.reason ?? ''), output };
  }

  const reentry = (env: Record<string, string> = LOOP_ON, context: Record<string, unknown> = {}) =>
    run({ stop_hook_active: true, ...context }, env);

  async function writeMission(overrides: Record<string, unknown> = {}, shared = false): Promise<string> {
    const path = resolveSessionStatePaths('autoresearch', shared ? undefined : sessionId, repo).effectiveWrite;
    const state = {
      active: true, current_phase: 'running', mission_slug: 'missions-demo', iteration: 3,
      started_at: STARTED_AT,
      deadline_at: new Date(Date.now() + 60 * 60_000).toISOString(),
      ...(!shared && { session_id: sessionId }), ...overrides,
    };
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(state));
    return path;
  }

  async function setMissionFields(path: string, fields: Record<string, unknown>): Promise<void> {
    const state = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    await writeFile(path, JSON.stringify({ ...state, ...fields }));
  }

  async function writeSessionState(mode: string): Promise<void> {
    const path = resolveSessionStatePaths(mode, sessionId, repo).effectiveWrite;
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({
      active: true, session_id: sessionId, started_at: new Date().toISOString(),
      iteration: 1, max_iterations: 5, prompt: `${mode} control`,
    }));
  }

  async function writeRunningBackgroundTask(): Promise<void> {
    const path = resolveSessionStatePaths('hud', sessionId, repo).sessionScoped;
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({
      sessionId,
      backgroundTasks: [{ status: 'running', startedAt: new Date().toISOString() }],
    }));
  }

  /** A code edit recorded by the discipline counter, as the PostToolUse hook records it. Docs (.md) are not counted as code. */
  function recordEdit(): void {
    const hook = spawnSync(process.execPath, [join(root, 'scripts', 'run.cjs'), join('scripts', 'post-tool-verifier.mjs')], {
      cwd: root,
      encoding: 'utf8',
      input: JSON.stringify({
        session_id: sessionId,
        cwd: repo,
        hook_event_name: 'PostToolUse',
        tool_name: 'Edit',
        tool_input: { file_path: 'src/index.ts', old_string: 'hello', new_string: 'bye' },
        tool_response: { success: true },
      }),
      env: { PATH: process.env.PATH ?? '', HOME: repo, OMC_JEV_LOG_DIR: repo, OMC_JEV_QUIET: '1', OMC_DISCIPLINE: '1' },
    });
    expect(hook.status, hook.stderr).toBe(0);
  }

  it.each([
    ['unset', {}],
    ['0', { OMC_AUTORESEARCH_LOOP: '0' }],
    ['true', { OMC_AUTORESEARCH_LOOP: 'true' }],
  ])('releases a re-entrant Stop when the switch is %s, and writes no counter', async (_label, env) => {
    await writeMission();
    expect(run({ stop_hook_active: true }, env).shouldBlock).toBe(false);
    expect(existsSync(counterPath())).toBe(false);
  });

  it('blocks the first Stop as before and does not count it', async () => {
    await writeMission();
    const out = run({}, LOOP_ON);
    expect(out.shouldBlock).toBe(true);
    expect(out.reason).toContain('AUTORESEARCH - STATEFUL MISSION ACTIVE');
    expect(existsSync(counterPath())).toBe(false);
  });

  it('blocks a re-entrant Stop three times per iteration and releases the fourth', async () => {
    await writeMission({ iteration: 3 });
    for (let i = 0; i < 3; i++) {
      const out = reentry();
      expect(out.shouldBlock).toBe(true);
      expect(out.reason).toContain('Remaining runtime');
    }
    expect(reentry().shouldBlock).toBe(false);
    expect(readCounter()).toEqual({ mission_slug: 'missions-demo', started_at: STARTED_AT, iteration: 3, blocks: 3 });
  }, SLOW_TEST_MS);

  it('starts a new count for a new iteration and for a new mission start', async () => {
    const path = await writeMission({ iteration: 3 });
    for (let i = 0; i < 3; i++) reentry();
    expect(reentry().shouldBlock).toBe(false);

    await setMissionFields(path, { iteration: 4 });
    expect(reentry().shouldBlock).toBe(true);
    expect(readCounter()).toEqual({ mission_slug: 'missions-demo', started_at: STARTED_AT, iteration: 4, blocks: 1 });

    const restarted = new Date(Date.now() - 1000).toISOString();
    await setMissionFields(path, { started_at: restarted });
    expect(reentry().shouldBlock).toBe(true);
    expect(readCounter()).toEqual({ mission_slug: 'missions-demo', started_at: restarted, iteration: 4, blocks: 1 });
  }, SLOW_TEST_MS);

  it('releases once the deadline has passed and saves the mission as stopped', async () => {
    const path = await writeMission({ deadline_at: new Date(Date.now() - 1000).toISOString() });
    expect(reentry().shouldBlock).toBe(false);
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({
      active: false, current_phase: 'stopped', stop_reason: 'max-runtime ceiling reached',
    });
    expect(existsSync(counterPath())).toBe(false);
  });

  it('releases a re-entrant Stop when the mission has no known deadline', async () => {
    await writeMission({ deadline_at: undefined, started_at: undefined });
    expect(reentry().shouldBlock).toBe(false);
    expect(existsSync(counterPath())).toBe(false);
  });

  it('releases a re-entrant Stop under a fresh cancel signal', async () => {
    await writeMission();
    const signal = resolveSessionStatePaths('cancel-signal', sessionId, repo).effectiveWrite;
    await mkdir(dirname(signal), { recursive: true });
    await writeFile(signal, JSON.stringify({ active: true, requested_at: new Date().toISOString() }));
    expect(reentry().shouldBlock).toBe(false);
    expect(existsSync(counterPath())).toBe(false);
  });

  it.each([
    { prompt: '/oh-my-claudecode:cancel --force' },
    { stop_reason: 'user_interrupt' },
    { stop_reason: 'rate_limit' },
  ])('releases a re-entrant Stop on the bypass %j', async (context) => {
    await writeMission();
    expect(reentry(LOOP_ON, context).shouldBlock).toBe(false);
    expect(existsSync(counterPath())).toBe(false);
  });

  it('releases a re-entrant Stop while owned background work is pending', async () => {
    await writeMission();
    await writeRunningBackgroundTask();
    expect(reentry().shouldBlock).toBe(false);
    expect(existsSync(counterPath())).toBe(false);
  });

  it('releases a re-entrant Stop when the counter cannot be read or written', async () => {
    await writeMission();
    await mkdir(counterPath(), { recursive: true });
    expect(reentry().shouldBlock).toBe(false);
  });

  it.each(['ralph', 'autopilot', 'ultragoal'])('releases a re-entrant Stop while %s is active', async (mode) => {
    await writeMission();
    await writeSessionState(mode);
    expect(reentry().shouldBlock).toBe(false);
    expect(existsSync(counterPath())).toBe(false);
  });

  it('counts a legacy mission in this session directory', async () => {
    await writeMission({}, true);
    expect(reentry().shouldBlock).toBe(true);
    expect(readCounter()).toMatchObject({ mission_slug: 'missions-demo', blocks: 1 });
  });

  it('releases a re-entrant Stop on a shared mission that another session owns, and writes no counter', async () => {
    await writeMission({ session_id: 'another-session' }, true);
    expect(reentry().shouldBlock).toBe(false);
    expect(loopCounterFiles()).toEqual([]);
  });

  it("releases a re-entrant Stop when the session id is '../x', and writes no counter", async () => {
    await writeMission({}, true);
    expect(reentry(LOOP_ON, { session_id: '../x' }).shouldBlock).toBe(false);
    expect(loopCounterFiles()).toEqual([]);
  });

  it('leaves the loop counter as it is when a discipline block goes out on a re-entrant Stop', async () => {
    await writeMission();
    const loop = reentry({ ...LOOP_ON, OMC_DISCIPLINE: '1' }, { last_assistant_message: 'Fixed the bug.' });
    expect(loop.shouldBlock).toBe(true);
    expect(readCounter()).toMatchObject({ blocks: 1 });

    recordEdit();
    const discipline = reentry({ ...LOOP_ON, OMC_DISCIPLINE: '1' }, { last_assistant_message: 'Fixed the bug.' });
    expect(discipline.shouldBlock).toBe(true);
    expect(discipline.reason).toContain('Files were edited');
    expect(readCounter()).toMatchObject({ blocks: 1 });
  }, SLOW_TEST_MS);
});
