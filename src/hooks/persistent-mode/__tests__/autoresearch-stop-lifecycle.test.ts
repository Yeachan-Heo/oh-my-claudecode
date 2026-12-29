import { afterAll, afterEach, beforeAll, describe, it, expect, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { checkPersistentModes } from '../index.js';
import type { StopContext } from '../../todo-continuation/index.js';
import { provisionStandaloneStateLockBridge } from '../../../installer/index.js';
import { resolveSessionStatePaths } from '../../../lib/worktree-paths.js';
import { copyHookLibDir } from '../../../__tests__/helpers/hook-lib.js';

async function initRepo(): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), 'omc-autoresearch-parity-extra-'));
  execFileSync('git', ['init'], { cwd, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd, stdio: 'ignore' });
  await writeFile(join(cwd, 'README.md'), 'hello\n', 'utf-8');
  execFileSync('git', ['add', 'README.md'], { cwd, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd, stdio: 'ignore' });
  return cwd;
}

describe.each(['registered', 'template', 'TypeScript'])('autoresearch Stop lifecycle (%s)', (entry) => {
  const sessionId = 'autoresearch-stop';
  const root = process.cwd();
  let repo: string;
  let command = process.execPath;
  let args: string[];

  beforeAll(async () => {
    vi.stubEnv('OMC_STATE_DIR', undefined);
    repo = await initRepo();
    if (entry === 'template') {
      const hooks = join(repo, 'installed-hooks');
      await cp(join(root, 'templates/hooks'), hooks, { recursive: true });
      copyHookLibDir(join(hooks, 'lib'));
      provisionStandaloneStateLockBridge(root, join(hooks, 'lib/state-lock.mjs'));
      args = [join(hooks, 'persistent-mode.mjs')];
    } else if (entry === 'registered') {
      type Hook = { command: string; args: string[] };
      const manifest = JSON.parse(await readFile(join(root, 'hooks/hooks.json'), 'utf8'));
      const hooks: Hook[] = manifest.hooks.Stop.flatMap((group: { hooks: Hook[] }) => group.hooks);
      const hook = hooks.find(h => h.args?.some(arg => arg.endsWith('/scripts/persistent-mode.mjs')));
      if (!hook) throw new Error('Missing registered persistent-mode Stop hook');
      command = hook.command;
      args = hook.args.map(arg => arg.replace('${CLAUDE_PLUGIN_ROOT}', root));
    }
  });
  afterEach(async () => { await rm(join(repo, '.omc'), { recursive: true, force: true }); });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await rm(repo, { recursive: true, force: true });
  });

  async function stop(context: StopContext & { stop_hook_active?: boolean }) {
    if (entry === 'TypeScript') return checkPersistentModes(sessionId, repo, context);

    const output = JSON.parse(execFileSync(command, args, {
      cwd: repo,
      input: JSON.stringify({ hook_event_name: 'Stop', cwd: repo, session_id: sessionId, stop_hook_active: false, ...context }),
      env: { PATH: process.env.PATH, HOME: repo, USERPROFILE: repo, CLAUDE_PLUGIN_ROOT: entry === 'registered' ? root : undefined },
      encoding: 'utf8',
    }));
    if (output.decision !== 'block') expect(output.continue).toBe(true);
    return { shouldBlock: output.decision === 'block', message: output.reason };
  }

  async function run(
    overrides: Record<string, unknown> = {},
    { shared = false, context = {} }: { shared?: boolean; context?: StopContext } = {},
  ) {
    const path = resolveSessionStatePaths('autoresearch', shared ? undefined : sessionId, repo).effectiveWrite;
    const state = {
      active: true, current_phase: 'running', mission_slug: 'missions-demo', iteration: 3,
      started_at: new Date(Date.now() - 60_000).toISOString(),
      deadline_at: new Date(Date.now() + 60_000).toISOString(),
      ...(!shared && { session_id: sessionId }), ...overrides,
    };
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(state));
    const result = await stop(context);
    return { ...result, path, state, saved: JSON.parse(await readFile(path, 'utf8')) };
  }

  async function writeRunningBackgroundTask() {
    const path = resolveSessionStatePaths('hud', sessionId, repo).sessionScoped;
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({
      sessionId,
      backgroundTasks: [{ status: 'running', startedAt: new Date().toISOString() }],
    }));
  }

  it('blocks a running shared mission until the explicit deadline', async () => {
    const result = await run({ max_runtime_ms: 1 }, { shared: true });
    expect(result.shouldBlock).toBe(true);
    expect(result.message).toContain('AUTORESEARCH - STATEFUL MISSION ACTIVE');
    expect(result.message).toContain('Mission: missions-demo');
    expect(result.saved).toEqual({ ...result.state, last_checked_at: expect.any(String) });
  });

  it('blocks a mission started 3 h ago whose heartbeat is 1 h old, and refreshes the heartbeat', async () => {
    const heartbeat = new Date(Date.now() - 60 * 60_000).toISOString();
    const result = await run({
      started_at: new Date(Date.now() - 3 * 60 * 60_000).toISOString(),
      last_checked_at: heartbeat,
    });
    expect(result.shouldBlock).toBe(true);
    expect(Date.parse(result.saved.last_checked_at)).toBeGreaterThan(Date.parse(heartbeat));
    expect(result.saved).toEqual({ ...result.state, last_checked_at: expect.any(String) });
  });

  it('continues a session mission without a known deadline', async () => {
    const result = await run({ deadline_at: undefined, started_at: undefined });
    expect(result.shouldBlock).toBe(true);
    expect(result.message).toContain('Remaining runtime: unknown');
  });

  it('ignores stale state', async () => {
    const result = await run({ started_at: new Date(Date.now() - 3 * 60 * 60_000).toISOString() });
    expect(result.shouldBlock).toBe(false);
    expect(result.saved).toEqual(result.state);
  });

  it.each(['deadline_at', 'max_runtime_ms'])('releases and persists expiry via %s in place', async (source) => {
    const result = source === 'deadline_at'
      ? await run({ deadline_at: new Date(Date.now() - 1_000).toISOString() })
      : await run({ deadline_at: 'invalid', max_runtime_ms: 1_000 }, { shared: true });
    expect(result.shouldBlock).toBe(false);
    expect(result.saved).toMatchObject({
      ...result.state, active: false, current_phase: 'stopped', stop_reason: 'max-runtime ceiling reached',
      completed_at: expect.any(String),
    });
  });

  it.each(['completed', 'failed', 'stopped', 'cancelled'])('leaves %s missions unchanged', async (phase) => {
    const result = await run({ current_phase: phase, deadline_at: new Date(0).toISOString() });
    expect(result.shouldBlock).toBe(false);
    expect(result.saved).toEqual(result.state);
  });

  it('ignores a shared mission owned by another session', async () => {
    const result = await run({ _meta: { sessionId: 'other' } }, { shared: true });
    expect(result.shouldBlock).toBe(false);
    expect(result.saved).toEqual(result.state);
  });

  it('honors a fresh cancellation without stopping the mission', async () => {
    const path = resolveSessionStatePaths('cancel-signal', sessionId, repo).effectiveWrite;
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ active: true, requested_at: new Date().toISOString() }));
    const result = await run();
    expect(result.shouldBlock).toBe(false);
    expect(result.saved).toEqual(result.state);
  });

  it.each([
    { prompt: '/oh-my-claudecode:cancel --force' },
    { stop_reason: 'cancelled' },
    { tool_name: 'Skill', tool_input: { skill: 'oh-my-claudecode:cancel' } },
  ])('honors explicit cancellation %j before expiry', async (context) => {
    const result = await run({ deadline_at: new Date(0).toISOString() }, { context });
    expect(result.shouldBlock).toBe(false);
    expect(result.saved).toEqual(result.state);
  });

  it.each([
    { context: { stop_reason: 'end_turn', end_turn_reason: 'user_interrupt' } },
    { context: { endTurnReason: 'aborted' }, expired: true },
    { context: { stop_reason: 'rate_limit' } },
    { context: { end_turn_reason: 'quota_exhausted' } },
  ])('bypasses interruption or throttling %j without changing state', async ({ context, expired }) => {
    const result = await run(expired ? { deadline_at: new Date(0).toISOString() } : {}, { context });
    expect(result.shouldBlock).toBe(false);
    expect(result.saved).toEqual(result.state);
  });

  if (entry !== 'TypeScript') {
    it('persists expiry on re-entry without reblocking or overriding cancellation', async () => {
      const { path, state, shouldBlock } = await run();
      expect(shouldBlock).toBe(true);
      const reentry = { stop_hook_active: true };
      expect((await stop(reentry)).shouldBlock).toBe(false);
      expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ ...state, last_checked_at: expect.any(String) });

      const expired = { ...state, deadline_at: new Date(0).toISOString() };
      await writeFile(path, JSON.stringify(expired));
      const signal = resolveSessionStatePaths('cancel-signal', sessionId, repo).effectiveWrite;
      await writeFile(signal, JSON.stringify({ active: true, requested_at: new Date().toISOString() }));
      expect((await stop(reentry)).shouldBlock).toBe(false);
      expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(expired);

      await rm(signal, { force: true });
      expect((await stop(reentry)).shouldBlock).toBe(false);
      expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({
        ...expired, active: false, current_phase: 'stopped', stop_reason: 'max-runtime ceiling reached',
        completed_at: expect.any(String),
      });
    });
  }

  if (entry !== 'TypeScript') {
    it('keeps the heartbeat on re-entry and blocks again once it is an hour old', async () => {
      const { path, shouldBlock } = await run();
      expect(shouldBlock).toBe(true);
      expect((await stop({ stop_hook_active: true })).shouldBlock).toBe(false);
      const heartbeat = JSON.parse(await readFile(path, 'utf8'));
      expect(heartbeat.last_checked_at).toEqual(expect.any(String));

      await writeFile(path, JSON.stringify({ ...heartbeat, last_checked_at: new Date(Date.now() - 60 * 60_000).toISOString() }));
      expect((await stop({})).shouldBlock).toBe(true);
    });
  }

  it('releases on pending background work and refreshes the heartbeat', async () => {
    await writeRunningBackgroundTask();
    const result = await run();
    expect(result.shouldBlock).toBe(false);
    expect(result.saved).toEqual({ ...result.state, last_checked_at: expect.any(String) });
  });

  it('releases on pending background work without refreshing a 3 h old mission', async () => {
    await writeRunningBackgroundTask();
    const result = await run({ started_at: new Date(Date.now() - 3 * 60 * 60_000).toISOString() });
    expect(result.shouldBlock).toBe(false);
    expect(result.saved).toEqual(result.state);
  });

  it("leaves another session's mission unchanged while async work is pending", async () => {
    await writeRunningBackgroundTask();
    const result = await run({ _meta: { sessionId: 'other' } }, { shared: true });
    expect(result.shouldBlock).toBe(false);
    expect(result.saved).toEqual(result.state);
  });

  it('leaves the mission unchanged under a fresh cancel signal while async work is pending', async () => {
    await writeRunningBackgroundTask();
    const signal = resolveSessionStatePaths('cancel-signal', sessionId, repo).effectiveWrite;
    await mkdir(dirname(signal), { recursive: true });
    await writeFile(signal, JSON.stringify({ active: true, requested_at: new Date().toISOString() }));
    const result = await run();
    expect(result.shouldBlock).toBe(false);
    expect(result.saved).toEqual(result.state);
  });

  it('keeps Ralph blocking ahead of autoresearch', async () => {
    const path = resolveSessionStatePaths('ralph', sessionId, repo).effectiveWrite;
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({
      active: true, session_id: sessionId, started_at: new Date().toISOString(),
      iteration: 1, max_iterations: 5, prompt: 'Ralph control',
    }));
    const result = await run();
    expect(result.shouldBlock).toBe(true);
    expect(result.message).toContain('RALPH');
    expect(result.saved).toEqual(result.state);
  });
});
