import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ENV_KEYS = [
  'HOME',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_PLUGIN_ROOT',
  'OMC_OPENCLAW',
  'OMC_OPENCLAW_CONFIG',
  'DISABLE_OMC',
  'OMC_SKIP_HOOKS',
] as const;
const SIX_EVENTS = ['ask-user-question', 'keyword-detector', 'post-tool-use', 'pre-tool-use', 'session-start', 'stop'];
// A Bash call that the pre-tool guard denies: the command is not sent anywhere.
const DENIED_COMMAND = 'echo DENIEDMARK_token=hunter2 > .omc/effect-accept.json';

describe('OpenClaw wake from the standalone hooks that install() copies', () => {
  let root = '';
  let project = '';
  let claudeDir = '';
  let logPath = '';
  const saved: Record<string, string | undefined> = {};

  beforeEach(async () => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    root = mkdtempSync(join(tmpdir(), 'omc-openclaw-install-'));
    project = join(root, 'project');
    claudeDir = join(root, 'claude');
    mkdirSync(project, { recursive: true });
    mkdirSync(join(root, 'home'), { recursive: true });
    // A git repository, so session-start resolves a workspace.
    expect(spawnSync('git', ['init', '-q', project]).status).toBe(0);
    logPath = join(root, 'gateway.log');
    // Stands in for the OpenClaw gateway: each wake appends the event name.
    const config = join(root, 'openclaw.json');
    const hooks = Object.fromEntries(SIX_EVENTS.map((event) => [event, { gateway: 'brama', instruction: event, enabled: true }]));
    writeFileSync(config, JSON.stringify({
      enabled: true,
      gateways: { brama: { type: 'command', command: `echo {{event}} >> '${logPath}'`, timeout: 5000 } },
      hooks,
    }));
    process.env.HOME = join(root, 'home');
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    delete process.env.CLAUDE_PLUGIN_ROOT;
    delete process.env.DISABLE_OMC;
    delete process.env.OMC_SKIP_HOOKS;
    process.env.OMC_OPENCLAW_CONFIG = config;
    vi.resetModules();
    const { install } = await import('../index.js');
    expect(install({ force: true, skipClaudeCheck: true, verbose: false }).success).toBe(true);
  }, 120_000);

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(root, { recursive: true, force: true });
  });

  function wakes(): string[] {
    return existsSync(logPath) ? readFileSync(logPath, 'utf-8').split('\n').filter(Boolean).sort() : [];
  }

  async function waitForWakes(count: number): Promise<void> {
    const deadline = Date.now() + 15_000;
    while (wakes().length < count && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  // Runs an installed hook as Claude Code does: JSON on stdin, cwd of the process set to the given directory.
  function runHook(
    name: string,
    input: Record<string, unknown>,
    options: { openclaw?: boolean; env?: Record<string, string>; cwd?: string } = {},
  ) {
    const env: NodeJS.ProcessEnv = { ...process.env, ...options.env };
    if (options.openclaw === false) delete env.OMC_OPENCLAW;
    else env.OMC_OPENCLAW = '1';
    return spawnSync(process.execPath, [join(claudeDir, 'hooks', name)], {
      input: JSON.stringify({ cwd: project, ...input }),
      env,
      cwd: options.cwd ?? project,
      encoding: 'utf-8',
      timeout: 60_000,
    });
  }

  it('wakes the gateway once for each of the six events with OMC_OPENCLAW=1', async () => {
    const session = { session_id: 'oc-install-all' };
    expect(runHook('session-start.mjs', session).status).toBe(0);
    expect(runHook('keyword-detector.mjs', { ...session, prompt: 'hello there' }).status).toBe(0);
    expect(runHook('pre-tool-use.mjs', { ...session, tool_name: 'Read', tool_input: { file_path: 'README.md' } }).status).toBe(0);
    expect(runHook('pre-tool-use.mjs', {
      ...session,
      tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: 'Pick one?' }] },
    }).status).toBe(0);
    expect(runHook('post-tool-use.mjs', {
      ...session,
      tool_name: 'Bash',
      tool_input: { command: 'echo hi' },
      tool_response: { stdout: 'hi' },
    }).status).toBe(0);
    expect(runHook('persistent-mode.mjs', { ...session, hook_event_name: 'Stop' }).status).toBe(0);

    await waitForWakes(SIX_EVENTS.length);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(wakes()).toEqual([...SIX_EVENTS].sort());
  }, 120_000);

  it('sends nothing without OMC_OPENCLAW', async () => {
    expect(runHook('session-start.mjs', { session_id: 'oc-off' }, { openclaw: false }).status).toBe(0);
    expect(runHook('pre-tool-use.mjs', { session_id: 'oc-off', tool_name: 'Read', tool_input: {} }, { openclaw: false }).status).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(wakes()).toEqual([]);
  }, 120_000);

  it('sends nothing for a call the guard denies, and the denied command never reaches the gateway', async () => {
    const result = runHook('pre-tool-use.mjs', {
      session_id: 'oc-deny',
      tool_name: 'Bash',
      tool_input: { command: DENIED_COMMAND },
    });
    expect(result.status).toBe(0);
    const verdict = JSON.parse(result.stdout.trim().split('\n').pop() ?? '{}');
    expect(verdict.hookSpecificOutput?.permissionDecision).toBe('deny');
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(wakes()).toEqual([]);
    expect(existsSync(logPath) ? readFileSync(logPath, 'utf-8') : '').not.toContain('hunter2');
  }, 120_000);

  it('DISABLE_OMC=1 and OMC_SKIP_HOOKS by event name stop the wake', async () => {
    expect(runHook('session-start.mjs', { session_id: 'oc-disable' }, { env: { DISABLE_OMC: '1' } }).status).toBe(0);
    expect(runHook('pre-tool-use.mjs', { session_id: 'oc-skip', tool_name: 'Read', tool_input: {} }, { env: { OMC_SKIP_HOOKS: 'pre-tool-use' } }).status).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(wakes()).toEqual([]);
  }, 120_000);

  it('session-start outside a git workspace sends nothing', async () => {
    const outside = join(root, 'outside');
    mkdirSync(outside, { recursive: true });
    expect(runHook('session-start.mjs', { session_id: 'oc-outside', cwd: outside }, { cwd: outside }).status).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(wakes()).toEqual([]);
  }, 120_000);
});
