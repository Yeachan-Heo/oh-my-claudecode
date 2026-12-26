/**
 * Background limit (permissions.maxBackgroundTasks, OMC_MAX_BACKGROUND_TASKS). The PreToolUse hook takes a slot for a background Bash, Task or
 * Agent call and refuses it when the slots are full; the SubagentStop hook frees an agent slot; the Stop hook frees the bash slots the host
 * no longer lists as running. The hooks run through `scripts/run.cjs` with the payload on stdin, in a sandbox HOME and a project `ws`.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..');
const RUN_CJS = join('scripts', 'run.cjs');
const CHILD_TIMEOUT_MS = 30000;
const SID = 'background-limit-session';
const STATE_FILE = 'background-tasks.json';

let dir: string;
let ws: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'background-limit-'));
  ws = join(dir, 'ws');
  mkdirSync(ws, { recursive: true });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface HookRun {
  status: number | null;
  stdout: string;
  output: { continue?: boolean; decision?: string; hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } } | undefined;
}

function hookArgs(script: string, payload: Record<string, unknown>, env: Record<string, string>, action?: 'start' | 'stop') {
  return {
    cwd: REPO,
    encoding: 'utf8' as const,
    input: JSON.stringify({ cwd: ws, ...payload }),
    env: { PATH: process.env.PATH ?? '', HOME: dir, OMC_JEV_LOG_DIR: dir, OMC_JEV_QUIET: '1', ...env },
    timeout: CHILD_TIMEOUT_MS,
    args: [RUN_CJS, join('scripts', script), ...(action ? [action] : [])],
  };
}

function parseOutput(stdout: string): HookRun['output'] {
  try {
    return JSON.parse(stdout.trim());
  } catch {
    return undefined;
  }
}

/** One hook on stdin, run to its end. */
function runHook(script: string, payload: Record<string, unknown>, env: Record<string, string> = {}, action?: 'start' | 'stop'): HookRun {
  const { args, ...options } = hookArgs(script, payload, env, action);
  const run = spawnSync(process.execPath, args, options);
  return { status: run.status, stdout: run.stdout, output: parseOutput(run.stdout) };
}

/** The same hook run concurrently with another call of the same session: both start before either ends. */
function runHookAsync(script: string, payload: Record<string, unknown>, env: Record<string, string> = {}): Promise<HookRun> {
  const { args, ...options } = hookArgs(script, payload, env);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, options);
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, output: parseOutput(stdout) }));
    child.stdin.end(options.input);
  });
}

function bashCall(id: string, command: string, sid = SID): Record<string, unknown> {
  return { session_id: sid, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: id, tool_input: { command, run_in_background: true } };
}

function agentCall(id: string, sid = SID): Record<string, unknown> {
  return {
    session_id: sid,
    hook_event_name: 'PreToolUse',
    tool_name: 'Agent',
    tool_use_id: id,
    tool_input: { description: `task ${id}`, prompt: 'do the work', subagent_type: 'executor', run_in_background: true },
  };
}

function isDenied(run: HookRun): boolean {
  return run.output?.hookSpecificOutput?.permissionDecision === 'deny';
}

function denialReason(run: HookRun): string {
  return run.output?.hookSpecificOutput?.permissionDecisionReason ?? '';
}

/** Every file of this name under a directory: the state files the limit writes. */
function findFiles(root: string, name: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) found.push(...findFiles(path, name));
    else if (entry.name === name) found.push(path);
  }
  return found;
}

/** The session state file of this test session, where the limit keeps its slots. */
function slotFile(sid = SID): string {
  return join(dir, '.omc', 'state', 'sessions', sid, STATE_FILE);
}

function writeProjectConfig(json: string): void {
  mkdirSync(join(ws, '.claude'), { recursive: true });
  writeFileSync(join(ws, '.claude', 'omc.jsonc'), json);
}

describe('background limit without the key', () => {
  it('lets every background call pass and writes no state file', () => {
    for (const id of ['tu-1', 'tu-2', 'tu-3']) {
      expect(isDenied(runHook('pre-tool-enforcer.mjs', bashCall(id, `echo ${id}`)))).toBe(false);
    }
    expect(findFiles(dir, STATE_FILE)).toEqual([]);
  });

  it('leaves a Stop without the key with the same answer as before', () => {
    const stop = runHook('persistent-mode.mjs', { session_id: SID, hook_event_name: 'Stop', background_tasks: [] });
    expect(stop.output?.decision).toBeUndefined();
    expect(findFiles(dir, STATE_FILE)).toEqual([]);
  });
});

describe('background limit with OMC_MAX_BACKGROUND_TASKS', () => {
  it('refuses the third background Bash call with the count and the key', () => {
    const env = { OMC_MAX_BACKGROUND_TASKS: '2' };
    expect(isDenied(runHook('pre-tool-enforcer.mjs', bashCall('tu-1', 'echo a'), env))).toBe(false);
    expect(isDenied(runHook('pre-tool-enforcer.mjs', bashCall('tu-2', 'echo b'), env))).toBe(false);
    const third = runHook('pre-tool-enforcer.mjs', bashCall('tu-3', 'echo c'), env);
    expect(isDenied(third)).toBe(true);
    expect(denialReason(third)).toContain('2/2');
    expect(denialReason(third)).toContain('OMC_MAX_BACKGROUND_TASKS');
  });

  it('does not count a foreground call', () => {
    const env = { OMC_MAX_BACKGROUND_TASKS: '1' };
    const foreground = { ...bashCall('tu-f', 'echo f'), tool_input: { command: 'echo f' } };
    expect(isDenied(runHook('pre-tool-enforcer.mjs', foreground, env))).toBe(false);
    expect(isDenied(runHook('pre-tool-enforcer.mjs', foreground, env))).toBe(false);
  });

  it('lets two parallel background calls not pass the limit together', async () => {
    const env = { OMC_MAX_BACKGROUND_TASKS: '1' };
    const runs = await Promise.all([
      runHookAsync('pre-tool-enforcer.mjs', bashCall('tu-p1', 'echo p1'), env),
      runHookAsync('pre-tool-enforcer.mjs', bashCall('tu-p2', 'echo p2'), env),
    ]);
    expect(runs.filter(isDenied)).toHaveLength(1);
  });

  it('keeps another session independent', () => {
    const env = { OMC_MAX_BACKGROUND_TASKS: '1' };
    expect(isDenied(runHook('pre-tool-enforcer.mjs', bashCall('tu-a1', 'echo a1'), env))).toBe(false);
    expect(isDenied(runHook('pre-tool-enforcer.mjs', bashCall('tu-a2', 'echo a2'), env))).toBe(true);
    expect(isDenied(runHook('pre-tool-enforcer.mjs', bashCall('tu-b1', 'echo b1', 'other-session'), env))).toBe(false);
  });

  it('passes a call when the state file cannot be read', () => {
    mkdirSync(join(dir, '.omc', 'state', 'sessions', SID), { recursive: true });
    writeFileSync(slotFile(), 'not json');
    expect(isDenied(runHook('pre-tool-enforcer.mjs', bashCall('tu-c1', 'echo c1'), { OMC_MAX_BACKGROUND_TASKS: '1' }))).toBe(false);
  });

  it('does not count a slot past its 30-minute expiry', () => {
    mkdirSync(join(dir, '.omc', 'state', 'sessions', SID), { recursive: true });
    writeFileSync(slotFile(), JSON.stringify([{ id: 'old', kind: 'bash', sha: 'x', at: 0 }]));
    expect(isDenied(runHook('pre-tool-enforcer.mjs', bashCall('tu-e1', 'echo e1'), { OMC_MAX_BACKGROUND_TASKS: '1' }))).toBe(false);
  });
});

describe('background limit from the config file', () => {
  it('reads permissions.maxBackgroundTasks from the project config', () => {
    writeProjectConfig('{ "permissions": { "maxBackgroundTasks": 1 } }');
    expect(isDenied(runHook('pre-tool-enforcer.mjs', bashCall('tu-f1', 'echo f1')))).toBe(false);
    const second = runHook('pre-tool-enforcer.mjs', bashCall('tu-f2', 'echo f2'));
    expect(isDenied(second)).toBe(true);
    expect(denialReason(second)).toContain('permissions.maxBackgroundTasks');
  });

  it('lets the variable win over the config file', () => {
    writeProjectConfig('{ "permissions": { "maxBackgroundTasks": 1 } }');
    const env = { OMC_MAX_BACKGROUND_TASKS: '2' };
    expect(isDenied(runHook('pre-tool-enforcer.mjs', bashCall('tu-v1', 'echo v1'), env))).toBe(false);
    expect(isDenied(runHook('pre-tool-enforcer.mjs', bashCall('tu-v2', 'echo v2'), env))).toBe(false);
  });
});

describe('background limit: ends of tasks', () => {
  it('frees an agent slot when the agent stops, so the next agent passes', () => {
    const env = { OMC_MAX_BACKGROUND_TASKS: '2' };
    expect(isDenied(runHook('pre-tool-enforcer.mjs', agentCall('tu-a1'), env))).toBe(false);
    expect(isDenied(runHook('pre-tool-enforcer.mjs', agentCall('tu-a2'), env))).toBe(false);
    expect(isDenied(runHook('pre-tool-enforcer.mjs', agentCall('tu-a3'), env))).toBe(true);

    runHook('subagent-tracker.mjs', { session_id: SID, hook_event_name: 'SubagentStop', agent_id: 'ag-1', agent_type: 'executor', output: 'done' }, env, 'stop');

    expect(isDenied(runHook('pre-tool-enforcer.mjs', agentCall('tu-a4'), env))).toBe(false);
  });

  it('frees the bash slots the host no longer lists as running at Stop, and keeps the listed one', () => {
    const env = { OMC_MAX_BACKGROUND_TASKS: '2' };
    expect(isDenied(runHook('pre-tool-enforcer.mjs', bashCall('tu-s1', 'echo s1'), env))).toBe(false);
    expect(isDenied(runHook('pre-tool-enforcer.mjs', bashCall('tu-s2', 'echo s2'), env))).toBe(false);

    const stop = runHook('persistent-mode.mjs', {
      session_id: SID,
      hook_event_name: 'Stop',
      background_tasks: [{ id: 'host-s2', type: 'shell', status: 'running', command: 'echo s2' }],
    }, env);
    expect(stop.output?.decision).toBeUndefined();

    // echo s1 is no longer listed: its slot is free. echo s2 is still listed: it still holds one.
    expect(isDenied(runHook('pre-tool-enforcer.mjs', bashCall('tu-s3', 'echo s3'), env))).toBe(false);
    expect(isDenied(runHook('pre-tool-enforcer.mjs', bashCall('tu-s4', 'echo s4'), env))).toBe(true);
  });

  it('changes nothing at Stop when the payload has no task list', () => {
    const env = { OMC_MAX_BACKGROUND_TASKS: '1' };
    expect(isDenied(runHook('pre-tool-enforcer.mjs', bashCall('tu-n1', 'echo n1'), env))).toBe(false);
    runHook('persistent-mode.mjs', { session_id: SID, hook_event_name: 'Stop' }, env);
    expect(isDenied(runHook('pre-tool-enforcer.mjs', bashCall('tu-n2', 'echo n2'), env))).toBe(true);
  });
});
