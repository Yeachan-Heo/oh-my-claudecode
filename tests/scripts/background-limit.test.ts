/**
 * Background limit (permissions.maxBackgroundTasks, OMC_MAX_BACKGROUND_TASKS). Each hook runs through `scripts/run.cjs` with its payload on stdin,
 * in a sandbox HOME and a project `ws`:
 *  - PreToolUse (pre-tool-enforcer.mjs) reserves a slot for a background call when its decision is not a deny;
 *  - PostToolUse (post-tool-verifier.mjs) records the running task the host's response names, drops the reservation otherwise, and ends the
 *    record of a task that TaskStop names or a TaskOutput reports finished;
 *  - PostToolUseFailure (post-tool-use-failure.mjs) drops the reservation of a failed call;
 *  - PermissionDenied (check-queue-release.mjs) drops the reservation of a denied background call;
 *  - SubagentStop (subagent-tracker.mjs stop) drops the record of its own agent and settles the list the host sends;
 *  - Stop (persistent-mode.mjs) settles the running records against the host's task list.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..');
const RUN_CJS = join('scripts', 'run.cjs');
const CHILD_TIMEOUT_MS = 30000;
const SID = 'background-limit-session';
const STATE_FILE = 'background-tasks.json';
const MINUTE = 60 * 1000;

let dir: string;
let ws: string;

beforeEach(() => {
  dir = mkdtempSync(join(realpathSync.native(tmpdir()), 'background-limit-'));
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

type Entry =
  | { state: 'reserved'; toolUseId: string; at: number }
  | { state: 'running'; id: string; kind: 'bash' | 'agent'; toolUseId?: string; at: number; confirmed?: boolean };

function hookArgs(script: string, payload: Record<string, unknown>, env: Record<string, string>, action?: string) {
  return {
    cwd: REPO,
    encoding: 'utf8' as const,
    input: JSON.stringify({ cwd: ws, ...payload }),
    env: { PATH: process.env.PATH ?? '', HOME: dir, USERPROFILE: dir, OMC_JEV_LOG_DIR: dir, OMC_JEV_QUIET: '1', ...env },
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
function runHook(script: string, payload: Record<string, unknown>, env: Record<string, string> = {}, action?: string): HookRun {
  const { args, ...options } = hookArgs(script, payload, env, action);
  const run = spawnSync(process.execPath, args, options);
  return { status: run.status, stdout: run.stdout, output: parseOutput(run.stdout) };
}

/** The same hook run concurrently with another: both start before either ends. */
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

const LIMIT = (n: number) => ({ OMC_MAX_BACKGROUND_TASKS: String(n) });

// The hooks' payloads, as Claude Code sends them.
const pre = (toolUseId: string, toolName: string, toolInput: Record<string, unknown>, env: Record<string, string> = {}) => runHook('pre-tool-enforcer.mjs', {
  session_id: SID, hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: toolInput, tool_use_id: toolUseId,
}, env);
/** A PreToolUse of a call made from inside a subagent: the payload names the subagent. */
const preInside = (agentId: string, toolUseId: string, toolName: string, toolInput: Record<string, unknown>, env: Record<string, string> = {}) => runHook('pre-tool-enforcer.mjs', {
  session_id: SID, hook_event_name: 'PreToolUse', agent_id: agentId, tool_name: toolName, tool_input: toolInput, tool_use_id: toolUseId,
}, env);
const preAsync = (toolUseId: string, toolName: string, toolInput: Record<string, unknown>, env: Record<string, string>) => runHookAsync('pre-tool-enforcer.mjs', {
  session_id: SID, hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: toolInput, tool_use_id: toolUseId,
}, env);
const post = (toolUseId: string, toolName: string, toolInput: Record<string, unknown>, response: unknown, env: Record<string, string> = {}) => runHook('post-tool-verifier.mjs', {
  session_id: SID, hook_event_name: 'PostToolUse', tool_name: toolName, tool_input: toolInput, tool_use_id: toolUseId, tool_response: response,
}, env);
const failed = (toolUseId: string, toolName: string, toolInput: Record<string, unknown>, env: Record<string, string> = {}) => runHook('post-tool-use-failure.mjs', {
  session_id: SID, hook_event_name: 'PostToolUseFailure', tool_name: toolName, tool_input: toolInput, tool_use_id: toolUseId, error: 'failed', is_interrupt: false,
}, env);
const subagentStop = (agentId: string, env: Record<string, string> = {}, backgroundTasks?: unknown[]) => runHook('subagent-tracker.mjs', {
  session_id: SID, hook_event_name: 'SubagentStop', agent_id: agentId, agent_type: 'executor', last_assistant_message: 'Done.',
  ...(backgroundTasks === undefined ? {} : { background_tasks: backgroundTasks }),
}, env, 'stop');
const stop = (backgroundTasks: unknown[] | undefined, env: Record<string, string> = {}) => runHook('persistent-mode.mjs', {
  session_id: SID, hook_event_name: 'Stop', ...(backgroundTasks === undefined ? {} : { background_tasks: backgroundTasks }),
}, env);

const bashInput = (command: string) => ({ command, run_in_background: true });
const agentInput = (description: string) => ({ description, prompt: 'do the work', subagent_type: 'executor' });
const launchText = (id: string) => `Command running in background with ID: ${id}. Output is being written to: /tmp/${id}.output.`;
const agentLaunch = (agentId: string) => ({ status: 'async_launched', agentId, isAsync: true });

function isDenied(run: HookRun): boolean {
  return run.output?.hookSpecificOutput?.permissionDecision === 'deny';
}

function denialReason(run: HookRun): string {
  return run.output?.hookSpecificOutput?.permissionDecisionReason ?? '';
}

function findFiles(root: string, name: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) found.push(...findFiles(path, name));
    else if (entry.name === name) found.push(path);
  }
  return found;
}

/** The state file of this test session: the limit keeps its reservations and records here. */
function statePath(): string {
  return join(dir, '.omc', 'state', 'sessions', SID, STATE_FILE);
}

function entries(): Entry[] {
  try {
    return JSON.parse(readFileSync(statePath(), 'utf8'));
  } catch {
    return [];
  }
}

function writeEntries(list: Entry[]): void {
  mkdirSync(join(dir, '.omc', 'state', 'sessions', SID), { recursive: true });
  writeFileSync(statePath(), JSON.stringify(list));
}

/** The agent pool's reservation files of this test (OMC_JEV_LOG_DIR is the test directory). */
function poolReservations(): string[] {
  try {
    return readdirSync(join(dir, 'pool-agents')).filter((name) => name.endsWith('.json'));
  } catch {
    return [];
  }
}

function writeProjectConfig(json: string): void {
  mkdirSync(join(ws, '.claude'), { recursive: true });
  writeFileSync(join(ws, '.claude', 'omc.jsonc'), json);
}

/** A TaskStop of a background task: the call names the task by its id. */
const taskStop = (toolUseId: string, taskId: string, env: Record<string, string> = {}) => post(toolUseId, 'TaskStop', { task_id: taskId }, 'Stopped', env);

/**
 * A PermissionDenied of a Bash call the host refused, run on check-queue-release.mjs itself, without the runner: the release does not depend
 * on how the runner gates it. Returns the exit status.
 */
const denied = (toolUseId: string, toolInput: Record<string, unknown>, env: Record<string, string> = {}): number | null => spawnSync(
  process.execPath,
  [join(REPO, 'scripts', 'check-queue-release.mjs')],
  {
    cwd: REPO,
    encoding: 'utf8' as const,
    input: JSON.stringify({ cwd: ws, session_id: SID, hook_event_name: 'PermissionDenied', tool_name: 'Bash', tool_input: toolInput, tool_use_id: toolUseId, reason: 'denied' }),
    env: { PATH: process.env.PATH ?? '', HOME: dir, OMC_JEV_LOG_DIR: dir, OMC_JEV_QUIET: '1', ...env },
    timeout: CHILD_TIMEOUT_MS,
  },
).status;

describe('background limit without the key', () => {
  it('writes no state file and denies nothing across the five hooks', () => {
    expect(isDenied(pre('tu-n1', 'Bash', bashInput('echo n1')))).toBe(false);
    expect(post('tu-n1', 'Bash', bashInput('echo n1'), launchText('bg-n1')).status).toBe(0);
    expect(pre('tu-n2', 'Agent', agentInput('n2')).output?.hookSpecificOutput?.permissionDecision).not.toBe('deny');
    expect(failed('tu-n2', 'Agent', agentInput('n2')).status).toBe(0);
    expect(subagentStop('ag-n2').status).toBe(0);
    expect(stop([]).status).toBe(0);
    expect(taskStop('tu-n3', 'bg-n1').status).toBe(0);
    expect(findFiles(dir, STATE_FILE)).toEqual([]);
  });

  it('a Bash call with run_in_background false is not counted even with the key', () => {
    const env = LIMIT(1);
    expect(isDenied(pre('tu-f1', 'Bash', { command: 'echo f1' }, env))).toBe(false);
    expect(isDenied(pre('tu-f2', 'Bash', { command: 'echo f2' }, env))).toBe(false);
    expect(entries()).toEqual([]);
  });
});

describe('H1: a call another gate denies takes no slot', () => {
  it('a skill named as an agent is refused by the skill-vs-agent guard, and the next background call still passes', () => {
    const env = LIMIT(1);
    const refused = pre('tu-ralph', 'Agent', { ...agentInput('ralph'), subagent_type: 'oh-my-claudecode:ralph', run_in_background: true }, env);
    expect(isDenied(refused)).toBe(true);
    expect(denialReason(refused)).not.toContain('Background task limit');
    expect(entries().find((e) => e.state === 'reserved' && e.toolUseId === 'tu-ralph')).toBeUndefined();

    expect(isDenied(pre('tu-exec', 'Agent', { ...agentInput('exec'), run_in_background: true }, env))).toBe(false);
  });
});

describe('H2: an Agent call with no run_in_background counts as background', () => {
  it('a second default-background agent is refused once the first one launched in the background', () => {
    const env = LIMIT(1);
    expect(isDenied(pre('tu-a1', 'Agent', agentInput('a1'), env))).toBe(false);
    post('tu-a1', 'Agent', agentInput('a1'), agentLaunch('ag-a1'), env);
    expect(entries()).toEqual([expect.objectContaining({ state: 'running', id: 'ag-a1', kind: 'agent' })]);

    const second = pre('tu-a2', 'Agent', agentInput('a2'), env);
    expect(isDenied(second)).toBe(true);
    expect(denialReason(second)).toContain('1/1');
    expect(denialReason(second)).toContain('OMC_MAX_BACKGROUND_TASKS');
  });

  it('a foreground agent (run_in_background false) takes no slot and leaves no record', () => {
    const env = LIMIT(1);
    expect(isDenied(pre('tu-fg', 'Agent', { ...agentInput('fg'), run_in_background: false }, env))).toBe(false);
    post('tu-fg', 'Agent', { ...agentInput('fg'), run_in_background: false }, 'Agent finished: done', env);
    expect(entries()).toEqual([]);
  });

  it('S3: with CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1 an Agent call with no flag is not counted', () => {
    const env = { ...LIMIT(1), CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' };
    expect(isDenied(pre('tu-d1', 'Agent', agentInput('d1'), env))).toBe(false);
    expect(isDenied(pre('tu-d2', 'Agent', agentInput('d2'), env))).toBe(false);
    expect(entries()).toEqual([]);
  });

  it('S3: an Agent call with no flag made from inside a subagent is not counted, and an explicit one is', () => {
    const env = LIMIT(1);
    expect(isDenied(preInside('ag-outer', 'tu-in1', 'Agent', agentInput('in1'), env))).toBe(false);
    expect(isDenied(preInside('ag-outer', 'tu-in2', 'Agent', agentInput('in2'), env))).toBe(false);
    expect(entries()).toEqual([]);

    expect(isDenied(preInside('ag-outer', 'tu-in3', 'Agent', { ...agentInput('in3'), run_in_background: true }, env))).toBe(false);
    expect(entries()).toEqual([expect.objectContaining({ state: 'reserved', toolUseId: 'tu-in3' })]);
  });
});

describe('H3: a SubagentStop frees only its own record', () => {
  it('a foreground agent stopping leaves a background agent counted, and its own stop frees the slot', () => {
    const env = LIMIT(1);
    pre('tu-a', 'Agent', agentInput('a'), env);
    post('tu-a', 'Agent', agentInput('a'), agentLaunch('ag-a'), env);

    subagentStop('ag-foreground', env);
    expect(entries()).toEqual([expect.objectContaining({ state: 'running', id: 'ag-a' })]);
    expect(isDenied(pre('tu-c1', 'Agent', agentInput('c1'), env))).toBe(true);

    subagentStop('ag-a', env);
    expect(entries()).toEqual([]);
    expect(isDenied(pre('tu-c2', 'Agent', agentInput('c2'), env))).toBe(false);
  });

  it('S4: a SubagentStop that carries background_tasks drops the bash record the host no longer lists', () => {
    const env = LIMIT(3);
    writeEntries([
      { state: 'running', id: 'bg-s1', kind: 'bash', at: Date.now() },
      { state: 'running', id: 'bg-s2', kind: 'bash', at: Date.now() },
    ]);
    subagentStop('ag-x', env, [{ id: 'bg-s2', type: 'shell', status: 'running', command: 'npm test' }]);
    expect(entries().map((entry) => ('id' in entry ? entry.id : entry.toolUseId))).toEqual(['bg-s2']);
  });
});

describe('M1: a call that never gets a launch frees its slot', () => {
  it('a failed background Agent call drops its reservation at PostToolUseFailure', () => {
    const env = LIMIT(1);
    expect(isDenied(pre('tu-x', 'Agent', { ...agentInput('x'), run_in_background: true }, env))).toBe(false);
    expect(entries()).toEqual([expect.objectContaining({ state: 'reserved', toolUseId: 'tu-x' })]);
    failed('tu-x', 'Agent', { ...agentInput('x'), run_in_background: true }, env);
    expect(entries()).toEqual([]);
    expect(isDenied(pre('tu-y', 'Agent', { ...agentInput('y'), run_in_background: true }, env))).toBe(false);
  });

  it('an agent that stops with an empty host task list leaves no record behind', () => {
    const env = LIMIT(1);
    pre('tu-s', 'Agent', agentInput('s'), env);
    post('tu-s', 'Agent', agentInput('s'), agentLaunch('ag-s'), env);
    stop([], env);
    expect(entries()).toEqual([]);
    expect(isDenied(pre('tu-t', 'Agent', agentInput('t'), env))).toBe(false);
  });
});

describe('M2: a Bash task is matched by its id, not by its command text', () => {
  it('a background command the host lists under a truncated command stays counted', () => {
    const env = LIMIT(1);
    const longCommand = `npm run dev ${'x'.repeat(1200)}`;
    expect(isDenied(pre('tu-long', 'Bash', bashInput(longCommand), env))).toBe(false);
    post('tu-long', 'Bash', bashInput(longCommand), launchText('bg-long'), env);

    const truncated = `${longCommand.slice(0, 1000)}… [+200 chars]`;
    stop([{ id: 'bg-long', type: 'shell', status: 'running', command: truncated }], env);
    expect(entries()).toEqual([expect.objectContaining({ state: 'running', id: 'bg-long', kind: 'bash' })]);
    expect(isDenied(pre('tu-next', 'Bash', bashInput('echo next'), env))).toBe(true);
  });

  it('a foreground command whose output merely contains the launch sentence is not counted', () => {
    const env = LIMIT(1);
    const output = `log: ${launchText('bg-fake')}\nok`;
    expect(isDenied(pre('tu-fake', 'Bash', { command: 'echo fake' }, env))).toBe(false);
    post('tu-fake', 'Bash', { command: 'echo fake' }, output, env);
    expect(entries()).toEqual([]);
    expect(isDenied(pre('tu-after', 'Bash', bashInput('echo after'), env))).toBe(false);
  });

  it('a background Bash whose response names no id is not counted and passes', () => {
    const env = LIMIT(1);
    expect(isDenied(pre('tu-noid', 'Bash', bashInput('echo noid'), env))).toBe(false);
    post('tu-noid', 'Bash', bashInput('echo noid'), 'started', env);
    expect(entries()).toEqual([]);
    expect(isDenied(pre('tu-noid2', 'Bash', bashInput('echo noid2'), env))).toBe(false);
  });

  it('S4: a Bash response object with backgroundTaskId counts, and a stdout that carries the sentence does not', () => {
    const env = LIMIT(1);
    pre('tu-obj', 'Bash', bashInput('npm run build'), env);
    post('tu-obj', 'Bash', bashInput('npm run build'), { stdout: '', stderr: '', backgroundTaskId: 'bg-obj' }, env);
    expect(entries()).toEqual([expect.objectContaining({ state: 'running', id: 'bg-obj', kind: 'bash' })]);
    expect(isDenied(pre('tu-obj2', 'Bash', bashInput('echo obj2'), env))).toBe(true);

    writeEntries([]);
    pre('tu-out', 'Bash', bashInput('echo out'), env);
    post('tu-out', 'Bash', bashInput('echo out'), { stdout: launchText('bg-stdout'), stderr: '' }, env);
    expect(entries()).toEqual([]);
  });

  it('S4: a PowerShell call with run_in_background counts with its backgroundTaskId', () => {
    const env = LIMIT(1);
    const ps = { command: 'Start-Sleep 5', run_in_background: true };
    expect(isDenied(pre('tu-ps', 'PowerShell', ps, env))).toBe(false);
    post('tu-ps', 'PowerShell', ps, { stdout: '', backgroundTaskId: 'bg-ps' }, env);
    expect(entries()).toEqual([expect.objectContaining({ state: 'running', id: 'bg-ps' })]);
    expect(isDenied(pre('tu-ps2', 'PowerShell', { command: 'Start-Sleep 1', run_in_background: true }, env))).toBe(true);
  });
});

describe('M3: a running record expires only without a host task list', () => {
  it('a record the host lists as running after 31 minutes is refreshed and kept', () => {
    const env = LIMIT(1);
    writeEntries([{ state: 'running', id: 'bg-dev', kind: 'bash', at: Date.now() - 31 * MINUTE }]);
    stop([{ id: 'bg-dev', type: 'shell', status: 'running', command: 'npm run dev' }], env);
    expect(entries()).toEqual([expect.objectContaining({ id: 'bg-dev' })]);
    expect(entries()[0].at).toBeGreaterThan(Date.now() - MINUTE);
    expect(isDenied(pre('tu-dev2', 'Bash', bashInput('echo dev2'), env))).toBe(true);
  });

  it('without a host task list a record past 30 minutes is dropped, and the next call passes', () => {
    const env = LIMIT(1);
    writeEntries([{ state: 'running', id: 'bg-old', kind: 'bash', at: Date.now() - 31 * MINUTE }]);
    expect(isDenied(pre('tu-old', 'Bash', bashInput('echo old'), env))).toBe(false);
  });

  it('a reservation is dropped after one minute whatever the host says', () => {
    const env = LIMIT(1);
    writeEntries([{ state: 'reserved', toolUseId: 'tu-stale', at: Date.now() - 2 * MINUTE }]);
    expect(isDenied(pre('tu-fresh', 'Bash', bashInput('echo fresh'), env))).toBe(false);
  });
});

describe('S1: a record the host confirmed has no time limit', () => {
  it('holds the slot past 30 minutes, and only the host dropping it or its agent ending frees it', () => {
    const env = LIMIT(1);
    writeEntries([{ state: 'running', id: 'bg-keep', kind: 'bash', confirmed: true, at: Date.now() - 31 * MINUTE }]);
    expect(isDenied(pre('tu-k1', 'Bash', bashInput('echo k1'), env))).toBe(true);

    stop(undefined, env);
    expect(entries()).toEqual([expect.objectContaining({ id: 'bg-keep' })]);
    expect(isDenied(pre('tu-k2', 'Bash', bashInput('echo k2'), env))).toBe(true);

    stop([], env);
    expect(entries()).toEqual([]);
    expect(isDenied(pre('tu-k3', 'Bash', bashInput('echo k3'), env))).toBe(false);
  });
});

describe('S2: TaskStop and a finished TaskOutput end the record of their task', () => {
  it('TaskStop ends the record of the task it names', () => {
    const env = LIMIT(1);
    pre('tu-t1', 'Bash', bashInput('npm run dev'), env);
    post('tu-t1', 'Bash', bashInput('npm run dev'), launchText('bg-dev2'), env);
    expect(isDenied(pre('tu-t2', 'Bash', bashInput('echo t2'), env))).toBe(true);

    taskStop('tu-stop', 'bg-dev2', env);
    expect(entries()).toEqual([]);
    expect(isDenied(pre('tu-t3', 'Bash', bashInput('echo t3'), env))).toBe(false);
  });

  it('a TaskOutput reporting the task finished ends its record; a running poll and a poll with no status keep it', () => {
    const env = LIMIT(1);
    pre('tu-o0', 'Bash', bashInput('npm test'), env);
    post('tu-o0', 'Bash', bashInput('npm test'), launchText('bg-poll'), env);

    post('tu-o1', 'TaskOutput', { task_id: 'bg-poll' }, '<task_id>bg-poll</task_id>\n<status>running</status>\n<result>...</result>', env);
    expect(entries()).toEqual([expect.objectContaining({ id: 'bg-poll' })]);
    post('tu-o2', 'TaskOutput', { task_id: 'bg-poll' }, 'partial output with no status', env);
    expect(entries()).toEqual([expect.objectContaining({ id: 'bg-poll' })]);

    post('tu-o3', 'TaskOutput', { task_id: 'bg-poll' }, '<task_id>bg-poll</task_id>\n<status>completed</status>\n<result>ok</result>', env);
    expect(entries()).toEqual([]);
  });
});

describe('N2: the refusal tells the truth about the slots', () => {
  it('names the 60-second reservation, the Stop and the 30-minute end, and offers the way out', () => {
    const env = LIMIT(1);
    pre('tu-l1', 'Bash', bashInput('echo l1'), env);
    post('tu-l1', 'Bash', bashInput('echo l1'), launchText('bg-l1'), env);
    stop(undefined, env);
    const refused = pre('tu-l2', 'Bash', bashInput('echo l2'), env);
    expect(isDenied(refused)).toBe(true);
    expect(denialReason(refused)).toContain('60 seconds');
    expect(denialReason(refused)).toContain('30 minutes');
    expect(denialReason(refused)).toContain('TaskStop');
    expect(denialReason(refused)).toContain('foreground');
    expect(denialReason(refused)).not.toContain('Wait for a running task');
  });
});

describe('a denied background call gives its slot back', () => {
  it('the refusal frees the reservation, and the next background call passes', () => {
    const env = LIMIT(1);
    expect(isDenied(pre('tu-d1', 'Bash', bashInput('echo d1'), env))).toBe(false);
    expect(isDenied(pre('tu-d2', 'Bash', bashInput('echo d2'), env))).toBe(true);

    expect(denied('tu-d1', bashInput('echo d1'), env)).toBe(0);
    expect(entries()).toEqual([]);
    expect(isDenied(pre('tu-d3', 'Bash', bashInput('echo d3'), env))).toBe(false);
  });

  it('a denied call that holds no reservation changes no record', () => {
    const env = LIMIT(1);
    pre('tu-k1', 'Bash', bashInput('echo k1'), env);
    post('tu-k1', 'Bash', bashInput('echo k1'), launchText('bg-k1'), env);
    const before = entries();
    expect(before).toEqual([expect.objectContaining({ id: 'bg-k1' })]);

    expect(denied('tu-fg', { command: 'echo fg' }, env)).toBe(0);
    expect(entries()).toEqual(before);
  });
});

describe('a denied background call gives its slot back through the runner', () => {
  // A PermissionDenied on check-queue-release.mjs through scripts/run.cjs, with the event argument hooks/hooks.json passes.
  const releaseDenied = (toolUseId: string, toolName: string, toolInput: Record<string, unknown>, env: Record<string, string>): HookRun => runHook(
    'check-queue-release.mjs',
    { session_id: SID, hook_event_name: 'PermissionDenied', tool_name: toolName, tool_input: toolInput, tool_use_id: toolUseId, reason: 'denied' },
    env,
    'PermissionDenied',
  );

  it('with the limit set in the environment, the runner starts the release and the next background call passes', () => {
    const env = LIMIT(1);
    expect(isDenied(pre('tu-rd1', 'Bash', bashInput('echo rd1'), env))).toBe(false);
    expect(isDenied(pre('tu-rd2', 'Bash', bashInput('echo rd2'), env))).toBe(true);

    expect(releaseDenied('tu-rd1', 'Bash', bashInput('echo rd1'), env).status).toBe(0);
    expect(entries()).toEqual([]);
    expect(isDenied(pre('tu-rd3', 'Bash', bashInput('echo rd3'), env))).toBe(false);
  });

  it('with the limit set in the project config, the runner starts the release', () => {
    writeProjectConfig('{ "permissions": { "maxBackgroundTasks": 1 } }');
    const env = { CLAUDE_PROJECT_DIR: ws };
    expect(isDenied(pre('tu-pc1', 'Bash', bashInput('echo pc1'), env))).toBe(false);
    expect(isDenied(pre('tu-pc2', 'Bash', bashInput('echo pc2'), env))).toBe(true);

    expect(releaseDenied('tu-pc1', 'Bash', bashInput('echo pc1'), env).status).toBe(0);
    expect(entries()).toEqual([]);
  });

  it('a refused background Agent call gives its slot back too', () => {
    const env = LIMIT(1);
    const input = { ...agentInput('ag1'), run_in_background: true };
    expect(isDenied(pre('tu-ag1', 'Agent', input, env))).toBe(false);
    expect(isDenied(pre('tu-ag2', 'Agent', { ...agentInput('ag2'), run_in_background: true }, env))).toBe(true);

    expect(releaseDenied('tu-ag1', 'Agent', input, env).status).toBe(0);
    expect(entries()).toEqual([]);
  });

  it('without the limit the runner starts no release, so the reservation stays', () => {
    writeEntries([{ state: 'reserved', toolUseId: 'tu-nl1', at: Date.now() }]);
    expect(releaseDenied('tu-nl1', 'Bash', bashInput('echo nl1'), {}).status).toBe(0);
    expect(entries()).toEqual([expect.objectContaining({ toolUseId: 'tu-nl1' })]);
  });
});

describe('parallel calls', () => {
  it('two parallel background calls with a limit of 1: exactly one is refused', async () => {
    const env = LIMIT(1);
    const runs = await Promise.all([
      preAsync('tu-p1', 'Bash', bashInput('echo p1'), env),
      preAsync('tu-p2', 'Bash', bashInput('echo p2'), env),
    ]);
    expect(runs.filter(isDenied)).toHaveLength(1);
  });
});

describe('the sessions are independent', () => {
  it('a full session does not refuse another one', () => {
    const env = LIMIT(1);
    expect(isDenied(pre('tu-a1', 'Bash', bashInput('echo a1'), env))).toBe(false);
    expect(isDenied(pre('tu-a2', 'Bash', bashInput('echo a2'), env))).toBe(true);
    const other = runHook('pre-tool-enforcer.mjs', { session_id: 'other-session', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: bashInput('echo b1'), tool_use_id: 'tu-b1' }, env);
    expect(isDenied(other)).toBe(false);
  });
});

describe('without a state file the Stop and SubagentStop hooks settle nothing', () => {
  it('give the same output with the limit set as without it, and write no state file', () => {
    expect(stop([], LIMIT(1)).output).toEqual(stop([], {}).output);
    expect(subagentStop('ag-ns', LIMIT(1), []).output).toEqual(subagentStop('ag-ns', {}, []).output);
    expect(existsSync(statePath())).toBe(false);
  });

  it('with a state file, a Stop still drops a bash record the host does not list', () => {
    writeEntries([{ state: 'running', id: 'bg-gone', kind: 'bash', at: Date.now() }]);
    stop([], LIMIT(3));
    expect(entries()).toEqual([]);
  });
});

describe('the config file sets the limit', () => {
  it('reads permissions.maxBackgroundTasks from the project config, and the variable wins over it', () => {
    writeProjectConfig('{ "permissions": { "maxBackgroundTasks": 1 } }');
    expect(isDenied(pre('tu-c1', 'Bash', bashInput('echo c1')))).toBe(false);
    expect(isDenied(pre('tu-c2', 'Bash', bashInput('echo c2')))).toBe(true);
    expect(isDenied(pre('tu-c3', 'Bash', bashInput('echo c3'), LIMIT(2)))).toBe(false);
  });
});

describe('the background limit and the agent pool together', () => {
  const POOL = (max: number) => ({ OMC_JEV_POOL: '1', OMC_JEV_POOL_MAX_AGENTS: String(max), OMC_JEV_LOG_DIR: dir });

  it('a call the background limit refuses takes no pool slot', () => {
    const env = { ...LIMIT(1), ...POOL(5) };
    expect(isDenied(pre('tu-pool1', 'Agent', { ...agentInput('p1'), run_in_background: true }, env))).toBe(false);
    expect(poolReservations()).toHaveLength(1);

    const refused = pre('tu-pool2', 'Agent', { ...agentInput('p2'), run_in_background: true }, env);
    expect(isDenied(refused)).toBe(true);
    expect(denialReason(refused)).toContain('1/1');
    expect(poolReservations()).toHaveLength(1);
  });

  it('a full pool refuses the call and leaves no background record', () => {
    const env = { ...LIMIT(5), ...POOL(1) };
    expect(isDenied(pre('tu-fg', 'Agent', { ...agentInput('fg'), run_in_background: false }, env))).toBe(false);
    expect(poolReservations()).toHaveLength(1);

    const refused = pre('tu-bg', 'Agent', { ...agentInput('bg'), run_in_background: true }, env);
    expect(isDenied(refused)).toBe(true);
    expect(denialReason(refused)).toContain('AGENT POOL');
    expect(entries()).toEqual([]);
    expect(poolReservations()).toHaveLength(1);
  });

  it('a launch the pool refuses after the background slot was taken gives the slot back', () => {
    // An invalid spend ceiling in hard mode refuses the launch inside settlePoolReservation, after the background slot is reserved.
    const env = { ...LIMIT(5), OMC_SPEND_CEILING_TOKENS: 'abc', OMC_SPEND_MODE: 'hard', OMC_JEV_LOG_DIR: dir };
    const refused = pre('tu-spend', 'Agent', { ...agentInput('s'), run_in_background: true }, env);
    expect(isDenied(refused)).toBe(true);
    expect(denialReason(refused)).toContain('OMC_SPEND_CEILING_TOKENS');
    expect(entries()).toEqual([]);
    expect(isDenied(pre('tu-spend2', 'Bash', bashInput('echo spend2'), { ...LIMIT(1), OMC_JEV_LOG_DIR: dir }))).toBe(false);
  });
});
