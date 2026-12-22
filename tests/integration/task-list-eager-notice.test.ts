// The task-list start notice of scripts/keyword-detector.mjs: the first prompt of a session that names no mode and is not a question gets a
// short notice. With OMC_TASK_LIST=1 and OMC_TASK_LIST_EAGER=1 the notice sends the plan to task_list; with OMC_TASK_LIST_EAGER=native (no
// task_list needed) it names the host's task tool, and only when the host gives that tool by default: CLAUDE_CODE_ENABLE_TODO_TOOLS=1, or
// the session model (recorded by SessionStart in session-model.json) is one of the models that have the task tools by default. It is
// printed at most once per session, and not when the prompt is in plan mode, when the session has a list already, or when a mode keyword
// is present. Every scenario runs the hook as a child process, as Claude Code does, and writes the list through the storage library.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import * as L from '../../scripts/lib/jev-task-list.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const hook = join(root, 'scripts', 'keyword-detector.mjs');
const sessionStartHook = join(root, 'scripts', 'session-start.mjs');
const SWITCHES = { OMC_TASK_LIST: '1', OMC_TASK_LIST_EAGER: '1' };
const NATIVE = { OMC_TASK_LIST_EAGER: 'native' };
const NOTICE = '[OMC TASK LIST]';
const SLOW = 60_000;
const TODOS = [{ content: 'Alpha', status: 'pending' }];
const PROMPT = 'Refactor the auth module and add tests';

const created: string[] = [];
let calls = 0;

interface Fixture { project: string; home: string; logs: string }

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'task-list-eager-'));
  created.push(dir);
  const project = join(dir, 'project');
  mkdirSync(project, { recursive: true });
  // SessionStart keeps its state under a project it recognizes as a workspace: a git repository.
  execFileSync('git', ['init'], { cwd: project, stdio: 'pipe' });
  return { project, home: join(dir, 'home'), logs: join(dir, 'logs') };
}

afterEach(() => {
  while (created.length) rmSync(created.pop(), { recursive: true, force: true });
});

// The environment of a hook run: the inherited variables of the hooks (OMC_*, DISABLE_OMC, CLAUDE_CODE_*) are dropped, then the scenario sets its own.
function hookEnv(f: Fixture, switches: Record<string, string>, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: Record<string, string> = { ...process.env } as Record<string, string>;
  for (const name of Object.keys(env)) if (/^(OMC_|DISABLE_OMC|CLAUDE_CODE_)/.test(name)) delete env[name];
  return { ...env, HOME: f.home, USERPROFILE: f.home, OMC_STATE_DIR: '', OMC_TASK_LIST_LOG_DIR: f.logs, ...switches, ...extra };
}

// One list call of the main thread, saved by the storage library exactly as the PostToolUse hook saves it.
function listCall(f: Fixture, sid: string, toolName: string, toolInput: Record<string, unknown>) {
  calls += 1;
  L.recordListCall(
    { session_id: sid, tool_name: toolName, tool_input: toolInput, tool_use_id: `tu-${calls}` },
    { OMC_TASK_LIST_LOG_DIR: f.logs },
  );
}

// One SessionStart of the main thread, as Claude Code runs it, with the model the host reports.
function sessionStart(f: Fixture, sid: string, model: string, switches: Record<string, string> = NATIVE) {
  execFileSync(process.execPath, [sessionStartHook], {
    cwd: f.project,
    input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: sid, cwd: f.project, source: 'startup', model }),
    encoding: 'utf8',
    env: hookEnv(f, switches, { OMC_NOTIFY: '0', CLAUDE_MODEL: '', ANTHROPIC_MODEL: '' }),
    timeout: 20_000,
  });
}

// One UserPromptSubmit of the main thread. The switches default to both L13 switches; extra variables come on top of them.
function prompt(
  f: Fixture,
  sid: string,
  text: string,
  opts: { permissionMode?: string; switches?: Record<string, string>; env?: Record<string, string> } = {},
) {
  const input: Record<string, unknown> = { hook_event_name: 'UserPromptSubmit', session_id: sid, cwd: f.project, prompt: text };
  if (opts.permissionMode !== undefined) input.permission_mode = opts.permissionMode;
  const stdout = execFileSync(process.execPath, [hook], {
    cwd: f.project,
    input: JSON.stringify(input),
    encoding: 'utf8',
    env: hookEnv(f, opts.switches ?? SWITCHES, opts.env),
    timeout: 20_000,
  });
  return JSON.parse(stdout.trim()) as { hookSpecificOutput?: { additionalContext?: string } };
}

// The context the hook adds to the prompt; '' when it adds none.
const contextOf = (r: { hookSpecificOutput?: { additionalContext?: string } }) => r.hookSpecificOutput?.additionalContext ?? '';

function marksOf(f: Fixture, sid: string): { eager?: unknown } {
  try {
    return JSON.parse(readFileSync(join(f.logs, 'marks', `${sid}.json`), 'utf8'));
  } catch {
    return {};
  }
}

describe('task-list start notice', () => {
  it('is printed at the first multi-step prompt, with the marks of the session recording it, and not again', () => {
    const f = makeFixture();
    const sid = 's1';
    const first = contextOf(prompt(f, sid, PROMPT));
    expect(first).toContain(NOTICE);
    expect(first).toContain('task_list');
    expect(Buffer.byteLength(first)).toBeLessThanOrEqual(700);
    expect(marksOf(f, sid).eager).toBeDefined();
    expect(contextOf(prompt(f, sid, PROMPT))).not.toContain(NOTICE);
  }, SLOW);

  it('is not spent by a question, and is printed by the next multi-step prompt', () => {
    const f = makeFixture();
    const sid = 's2';
    expect(contextOf(prompt(f, sid, 'What does this function do?'))).not.toContain(NOTICE);
    expect(marksOf(f, sid).eager).toBeUndefined();
    expect(contextOf(prompt(f, sid, PROMPT))).toContain(NOTICE);
  }, SLOW);

  it('is not spent by a prompt with a mode keyword', () => {
    const f = makeFixture();
    const sid = 's3';
    const r = contextOf(prompt(f, sid, 'use ralph to fix this in src/app.ts'));
    expect(r).toContain('[MAGIC KEYWORD: RALPH]');
    expect(r).not.toContain(NOTICE);
    expect(marksOf(f, sid).eager).toBeUndefined();
  }, SLOW);

  it('is not printed when the session has a list already', () => {
    const f = makeFixture();
    const sid = 's4';
    listCall(f, sid, 'TodoWrite', { todos: TODOS });
    expect(contextOf(prompt(f, sid, PROMPT))).not.toContain(NOTICE);
    expect(marksOf(f, sid).eager).toBeUndefined();
  }, SLOW);

  it('is not printed without OMC_TASK_LIST_EAGER', () => {
    const f = makeFixture();
    expect(contextOf(prompt(f, 's5', PROMPT, { switches: { OMC_TASK_LIST: '1' } }))).not.toContain(NOTICE);
  }, SLOW);

  it('is not printed in plan mode, and is not spent by it', () => {
    const f = makeFixture();
    const sid = 's6';
    expect(contextOf(prompt(f, sid, 'refactor the auth module', { permissionMode: 'plan' }))).not.toContain(NOTICE);
    expect(marksOf(f, sid).eager).toBeUndefined();
    expect(contextOf(prompt(f, sid, 'refactor the auth module', { permissionMode: 'default' }))).toContain(NOTICE);
  }, SLOW);
});

describe('task-list start notice with OMC_TASK_LIST_EAGER=native', () => {
  it('is not printed without the host task tools: no TODO tools switch and no session model record', () => {
    const f = makeFixture();
    expect(contextOf(prompt(f, 'n1', PROMPT, { switches: NATIVE }))).not.toContain(NOTICE);
    expect(marksOf(f, 'n1').eager).toBeUndefined();
  }, SLOW);

  it('names TaskCreate, not task_list, with CLAUDE_CODE_ENABLE_TODO_TOOLS=1 and without OMC_TASK_LIST', () => {
    const f = makeFixture();
    const r = contextOf(prompt(f, 'n2', PROMPT, { switches: NATIVE, env: { CLAUDE_CODE_ENABLE_TODO_TOOLS: '1' } }));
    expect(r).toContain(NOTICE);
    expect(r).toContain('TaskCreate');
    expect(r).not.toContain('task_list');
    expect(Buffer.byteLength(r)).toBeLessThanOrEqual(700);
  }, SLOW);

  it('names TodoWrite, not TaskCreate, when CLAUDE_CODE_ENABLE_TASKS=0', () => {
    const f = makeFixture();
    const r = contextOf(prompt(f, 'n3', PROMPT, { switches: NATIVE, env: { CLAUDE_CODE_ENABLE_TODO_TOOLS: '1', CLAUDE_CODE_ENABLE_TASKS: '0' } }));
    expect(r).toContain('TodoWrite');
    expect(r).not.toContain('TaskCreate');
    expect(r).not.toContain('task_list');
  }, SLOW);

  it('is not printed in plan mode, even with the TODO tools switch', () => {
    const f = makeFixture();
    const r = contextOf(prompt(f, 'n4', PROMPT, { switches: NATIVE, permissionMode: 'plan', env: { CLAUDE_CODE_ENABLE_TODO_TOOLS: '1' } }));
    expect(r).not.toContain(NOTICE);
    expect(marksOf(f, 'n4').eager).toBeUndefined();
  }, SLOW);

  it('takes the session model from SessionStart: a model with the task tools by default names TaskCreate', () => {
    const f = makeFixture();
    sessionStart(f, 'n5', 'claude-sonnet-4-6');
    const r = contextOf(prompt(f, 'n5', PROMPT, { switches: NATIVE }));
    expect(r).toContain('TaskCreate');
    expect(r).not.toContain('task_list');
  }, SLOW);

  it('takes an older model of a listed family as listed (claude-3-5-sonnet)', () => {
    const f = makeFixture();
    sessionStart(f, 'n6', 'claude-3-5-sonnet-20241022');
    expect(contextOf(prompt(f, 'n6', PROMPT, { switches: NATIVE }))).toContain('TaskCreate');
  }, SLOW);

  it('prints nothing for a session model that is newer than the list', () => {
    const f = makeFixture();
    sessionStart(f, 'n7', 'claude-opus-5');
    expect(contextOf(prompt(f, 'n7', PROMPT, { switches: NATIVE }))).not.toContain(NOTICE);
    expect(marksOf(f, 'n7').eager).toBeUndefined();
  }, SLOW);

  it('writes the session model record at SessionStart without OMC_MODEL_OVERLAY', () => {
    const f = makeFixture();
    sessionStart(f, 'n8', 'claude-haiku-4-5');
    const record = JSON.parse(readFileSync(join(f.project, '.omc', 'state', 'sessions', 'n8', 'session-model.json'), 'utf8')) as { model: string };
    expect(record.model).toBe('claude-haiku-4-5');
  }, SLOW);
});
