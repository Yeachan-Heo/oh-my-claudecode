/**
 * Plan-mode turn guard (OMC_PLAN_TURN_GUARD=1): keyword-detector.mjs records the prompt shape,
 * pre-tool-enforcer.mjs records the last main-thread tool, and workflow-drift-guard.mjs blocks a Stop
 * that ends a plan-mode turn with neither AskUserQuestion nor ExitPlanMode. Each hook runs as its own
 * process with a temporary home and state directory.
 */

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

import { spawnSync } from 'child_process';

const KEYWORD_DETECTOR = join(process.cwd(), 'scripts', 'keyword-detector.mjs');
const PRE_TOOL_ENFORCER = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');
const DRIFT_GUARD = join(process.cwd(), 'scripts', 'workflow-drift-guard.mjs');
const STATE_FILE = 'plan-turn.json';
const SESSION = 'plan-turn-session';

let tmp = '';
let homeDir = '';
let projectDir = '';
let stateDir = '';
let logDir = '';

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'plan-turn-guard-'));
  homeDir = join(tmp, 'home');
  projectDir = join(tmp, 'project');
  stateDir = join(tmp, 'state');
  logDir = join(tmp, 'logs');
  for (const dir of [homeDir, projectDir, stateDir, logDir]) {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
  }
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

// A boolean switches the guard on (true) or leaves it unset (false); a string is the raw value of OMC_PLAN_TURN_GUARD.
function hookEnv(enabled: boolean | string): NodeJS.ProcessEnv {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(OMC_|TYPESAFE_|CLAUDE|ANTHROPIC_|DISABLE_OMC|CODEX)/i.test(key)),
  );
  const env: NodeJS.ProcessEnv = {
    ...base,
    HOME: homeDir,
    USERPROFILE: homeDir,
    CLAUDE_CONFIG_DIR: join(homeDir, '.claude'),
    OMC_STATE_DIR: stateDir,
    OMC_JEV_LOG_DIR: logDir,
    OMC_JEV_QUIET: '1',
  };
  if (enabled === true) env.OMC_PLAN_TURN_GUARD = '1';
  else if (typeof enabled === 'string') env.OMC_PLAN_TURN_GUARD = enabled;
  return env;
}

function runHook(script: string, input: Record<string, unknown>, enabled: boolean | string = true): Record<string, unknown> {
  const result = spawnSync(process.execPath, [script], {
    input: JSON.stringify({ cwd: projectDir, session_id: SESSION, ...input }),
    encoding: 'utf8',
    env: hookEnv(enabled),
  });
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

function promptHook(promptId: string, prompt: string, permissionMode = 'plan', enabled: boolean | string = true) {
  return runHook(KEYWORD_DETECTOR, {
    hook_event_name: 'UserPromptSubmit',
    permission_mode: permissionMode,
    prompt_id: promptId,
    prompt,
  }, enabled);
}

function toolHook(promptId: string, toolName: string, extra: Record<string, unknown> = {}, enabled: boolean | string = true) {
  return runHook(PRE_TOOL_ENFORCER, {
    hook_event_name: 'PreToolUse',
    permission_mode: 'plan',
    prompt_id: promptId,
    tool_name: toolName,
    tool_input: toolName === 'Read' ? { file_path: join(projectDir, 'README.md') } : {},
    ...extra,
  }, enabled);
}

function stopHook(promptId: string, extra: Record<string, unknown> = {}, permissionMode = 'plan', enabled: boolean | string = true) {
  return runHook(DRIFT_GUARD, {
    hook_event_name: 'Stop',
    permission_mode: permissionMode,
    prompt_id: promptId,
    last_assistant_message: 'Here is the plan for the change.',
    ...extra,
  }, enabled);
}

function planTurnFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return planTurnFiles(path);
    return entry.name === STATE_FILE ? [path] : [];
  });
}

function readState(): Record<string, unknown> {
  const files = planTurnFiles(stateDir);
  expect(files).toHaveLength(1);
  return JSON.parse(readFileSync(files[0], 'utf8')) as Record<string, unknown>;
}

function resetState() {
  for (const file of planTurnFiles(stateDir)) rmSync(file, { force: true });
}

function isBlock(output: Record<string, unknown>) {
  return output.decision === 'block';
}

describe('plan-mode turn guard (OMC_PLAN_TURN_GUARD=1)', () => {
  it('blocks a plan-mode Stop that ended with no AskUserQuestion or ExitPlanMode', () => {
    resetState();
    promptHook('turn-1', 'add caching to the API');
    expect(isBlock(stopHook('turn-1'))).toBe(true);
  });

  it('does not block after ExitPlanMode, and records it as the last tool', () => {
    resetState();
    promptHook('turn-2', 'add caching to the API');
    toolHook('turn-2', 'ExitPlanMode');
    expect(readState()).toMatchObject({ prompt_id: 'turn-2', last_tool: 'ExitPlanMode', blocks: 0 });
    expect(stopHook('turn-2')).toEqual({ suppressOutput: true });
  });

  it('keeps the last tool of the turn: AskUserQuestion then Read still blocks', () => {
    resetState();
    promptHook('turn-3', 'add caching to the API');
    toolHook('turn-3', 'AskUserQuestion');
    toolHook('turn-3', 'Read');
    expect(readState()).toMatchObject({ last_tool: 'Read' });
    expect(isBlock(stopHook('turn-3'))).toBe(true);
  });

  it('ignores ExitPlanMode from a subagent: the state stays unchanged and Stop still blocks', () => {
    resetState();
    promptHook('turn-4', 'add caching to the API');
    const before = readFileSync(planTurnFiles(stateDir)[0], 'utf8');
    toolHook('turn-4', 'ExitPlanMode', { agent_id: 'agent-1' });
    expect(readFileSync(planTurnFiles(stateDir)[0], 'utf8')).toBe(before);
    expect(isBlock(stopHook('turn-4'))).toBe(true);
  });

  it('does not block a turn whose prompt is a question, also with trailing whitespace', () => {
    resetState();
    promptHook('turn-5', 'how does the cache work?   ');
    expect(readState()).toMatchObject({ prompt_is_question: true });
    expect(stopHook('turn-5')).toEqual({ suppressOutput: true });
  });

  it('does not block outside plan mode', () => {
    resetState();
    promptHook('turn-6', 'add caching to the API', 'default');
    expect(isBlock(stopHook('turn-6', {}, 'default'))).toBe(false);
    expect(stopHook('turn-6', {}, 'default')).toEqual({ suppressOutput: true });
  });

  it('does not block when the state belongs to another prompt_id', () => {
    resetState();
    promptHook('turn-7a', 'add caching to the API');
    expect(stopHook('turn-7b')).toEqual({ suppressOutput: true });
  });

  it('allows two blocks per prompt_id and no third without the stop_hook_active flag', () => {
    resetState();
    promptHook('turn-8', 'add caching to the API');
    expect(isBlock(stopHook('turn-8'))).toBe(true);
    expect(isBlock(stopHook('turn-8'))).toBe(true);
    expect(readState()).toMatchObject({ prompt_id: 'turn-8', blocks: 2 });
    expect(stopHook('turn-8')).toEqual({ suppressOutput: true });
  });

  it('gives no block with stop_hook_active true and leaves the counter unchanged; false blocks again', () => {
    resetState();
    promptHook('turn-9', 'add caching to the API');
    expect(stopHook('turn-9', { stop_hook_active: true })).toEqual({ suppressOutput: true });
    expect(readState()).toMatchObject({ blocks: 0 });
    expect(isBlock(stopHook('turn-9', { stop_hook_active: false }))).toBe(true);
    expect(readState()).toMatchObject({ blocks: 1 });
  });

  it('creates no state while the switch is off', () => {
    resetState();
    promptHook('turn-11', 'add caching to the API', 'plan', false);
    expect(planTurnFiles(stateDir)).toEqual([]);
  });

  it('leaves a state from a switch-on run untouched and gives no block while the switch is off', () => {
    resetState();
    promptHook('turn-10', 'add caching to the API');
    const before = readFileSync(planTurnFiles(stateDir)[0], 'utf8');
    toolHook('turn-10', 'Read', {}, false);
    expect(readFileSync(planTurnFiles(stateDir)[0], 'utf8')).toBe(before);
    expect(stopHook('turn-10', {}, 'plan', false)).toEqual({ suppressOutput: true });
    expect(readFileSync(planTurnFiles(stateDir)[0], 'utf8')).toBe(before);
    expect(isBlock(stopHook('turn-10'))).toBe(true);
  });

  it('does not block a Stop with the switch off when a state from an earlier enabled prompt exists, and leaves that state unchanged', () => {
    resetState();
    promptHook('turn-11', 'add caching to the API', 'plan', true);
    const before = readState();
    expect(before).toMatchObject({ prompt_id: 'turn-11', blocks: 0 });
    expect(stopHook('turn-11', {}, 'plan', false)).toEqual({ suppressOutput: true });
    expect(readState()).toEqual(before);
  });

  it('treats OMC_PLAN_TURN_GUARD values other than 1 as off, with a state present', () => {
    resetState();
    promptHook('turn-12', 'add caching to the API', 'plan', true);
    for (const value of ['true', '0']) {
      expect(stopHook('turn-12', {}, 'plan', value), value).toEqual({ suppressOutput: true });
    }
    expect(readState()).toMatchObject({ blocks: 0 });
  });

  it('does not block a Stop with the switch off when a state from an earlier enabled prompt exists, and leaves that state unchanged', () => {
    resetState();
    promptHook('turn-11', 'add caching to the API', 'plan', true);
    const before = readState();
    expect(before).toMatchObject({ prompt_id: 'turn-11', blocks: 0 });
    expect(stopHook('turn-11', {}, 'plan', false)).toEqual({ suppressOutput: true });
    expect(readState()).toEqual(before);
  });

  it('treats OMC_PLAN_TURN_GUARD values other than 1 as off, with a state present', () => {
    resetState();
    promptHook('turn-12', 'add caching to the API', 'plan', true);
    for (const value of ['true', '0']) {
      expect(stopHook('turn-12', {}, 'plan', value), value).toEqual({ suppressOutput: true });
    }
    expect(readState()).toMatchObject({ blocks: 0 });
  });

  it('with the switch turned off after a state was written, the tool and Stop hooks leave that state alone and do not block', () => {
    resetState();
    promptHook('turn-11', 'add caching to the API');
    const before = readFileSync(planTurnFiles(stateDir)[0], 'utf8');

    toolHook('turn-11', 'Read', {}, false);
    expect(readFileSync(planTurnFiles(stateDir)[0], 'utf8')).toBe(before);
    expect(stopHook('turn-11', {}, 'plan', false)).toEqual({ suppressOutput: true });
    expect(readFileSync(planTurnFiles(stateDir)[0], 'utf8')).toBe(before);

    // Control: the same state with the switch on blocks the Stop.
    expect(isBlock(stopHook('turn-11'))).toBe(true);
  });

  it('does not block and leaves a stale state unchanged while the switch is off', () => {
    resetState();
    promptHook('turn-11', 'add caching to the API');
    const before = readFileSync(planTurnFiles(stateDir)[0], 'utf8');
    expect(stopHook('turn-11', {}, 'plan', false)).toEqual({ suppressOutput: true });
    toolHook('turn-11', 'Read', {}, false);
    expect(readFileSync(planTurnFiles(stateDir)[0], 'utf8')).toBe(before);
  });
});
