// The task-list start notice of scripts/keyword-detector.mjs (both switches OMC_TASK_LIST=1 and OMC_TASK_LIST_EAGER=1): the first prompt of
// a session that names no mode and is not a question gets a short notice to send the plan to task_list. It is printed at most once per
// session, and not when the prompt is in plan mode, when the session has a list already, or when a mode keyword is present. Every
// scenario runs the hook as a child process, as Claude Code does, and writes the list through the storage library.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import * as L from '../../scripts/lib/jev-task-list.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const hook = join(root, 'scripts', 'keyword-detector.mjs');
const SWITCHES = { OMC_TASK_LIST: '1', OMC_TASK_LIST_EAGER: '1' };
const NOTICE = '[OMC TASK LIST]';
const SLOW = 60_000;
const TODOS = [{ content: 'Alpha', status: 'pending' }];

const created: string[] = [];
let calls = 0;

interface Fixture { project: string; home: string; logs: string }

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'task-list-eager-'));
  created.push(dir);
  const project = join(dir, 'project');
  mkdirSync(project, { recursive: true });
  return { project, home: join(dir, 'home'), logs: join(dir, 'logs') };
}

afterEach(() => {
  while (created.length) rmSync(created.pop(), { recursive: true, force: true });
});

// One list call of the main thread, saved by the storage library exactly as the PostToolUse hook saves it.
function listCall(f: Fixture, sid: string, toolName: string, toolInput: Record<string, unknown>) {
  calls += 1;
  L.recordListCall(
    { session_id: sid, tool_name: toolName, tool_input: toolInput, tool_use_id: `tu-${calls}` },
    { OMC_TASK_LIST_LOG_DIR: f.logs },
  );
}

// One UserPromptSubmit of the main thread. Switches are the environment switches of the hook; both are on by default.
function prompt(f: Fixture, sid: string, text: string, opts: { permissionMode?: string; switches?: Record<string, string> } = {}) {
  const env: Record<string, string> = { ...process.env } as Record<string, string>;
  for (const name of Object.keys(env)) if (/^(OMC_|DISABLE_OMC|CLAUDE_CODE_)/.test(name)) delete env[name];
  const input: Record<string, unknown> = { hook_event_name: 'UserPromptSubmit', session_id: sid, cwd: f.project, prompt: text };
  if (opts.permissionMode !== undefined) input.permission_mode = opts.permissionMode;
  const stdout = execFileSync(process.execPath, [hook], {
    cwd: f.project,
    input: JSON.stringify(input),
    encoding: 'utf8',
    env: {
      ...env,
      HOME: f.home,
      USERPROFILE: f.home,
      OMC_STATE_DIR: '',
      OMC_TASK_LIST_LOG_DIR: f.logs,
      ...(opts.switches ?? SWITCHES),
    },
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
    const first = contextOf(prompt(f, sid, 'Refactor the auth module and add tests'));
    expect(first).toContain(NOTICE);
    expect(first).toContain('task_list');
    expect(Buffer.byteLength(first)).toBeLessThanOrEqual(700);
    expect(marksOf(f, sid).eager).toBeDefined();
    expect(contextOf(prompt(f, sid, 'Refactor the auth module and add tests'))).not.toContain(NOTICE);
  }, SLOW);

  it('is not spent by a question, and is printed by the next multi-step prompt', () => {
    const f = makeFixture();
    const sid = 's2';
    expect(contextOf(prompt(f, sid, 'What does this function do?'))).not.toContain(NOTICE);
    expect(marksOf(f, sid).eager).toBeUndefined();
    expect(contextOf(prompt(f, sid, 'Refactor the auth module and add tests'))).toContain(NOTICE);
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
    expect(contextOf(prompt(f, sid, 'Refactor the auth module and add tests'))).not.toContain(NOTICE);
    expect(marksOf(f, sid).eager).toBeUndefined();
  }, SLOW);

  it('is not printed without OMC_TASK_LIST_EAGER', () => {
    const f = makeFixture();
    expect(contextOf(prompt(f, 's5', 'Refactor the auth module and add tests', { switches: { OMC_TASK_LIST: '1' } }))).not.toContain(NOTICE);
  }, SLOW);

  it('is not printed in plan mode, and is not spent by it', () => {
    const f = makeFixture();
    const sid = 's6';
    expect(contextOf(prompt(f, sid, 'refactor the auth module', { permissionMode: 'plan' }))).not.toContain(NOTICE);
    expect(marksOf(f, sid).eager).toBeUndefined();
    expect(contextOf(prompt(f, sid, 'refactor the auth module', { permissionMode: 'default' }))).toContain(NOTICE);
  }, SLOW);
});
