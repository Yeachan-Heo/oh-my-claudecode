// The task-list Stop reminder of scripts/persistent-mode.mjs (both switches OMC_TASK_LIST=1 and OMC_TASK_LIST_STOP=1): a Stop while the main
// list has open tasks is blocked with the open tasks numbered as task_list numbers them, at most three times per list version. Every
// scenario runs the hook as a child process, as Claude Code does, and writes the list through the storage library.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as L from '../../scripts/lib/jev-task-list.mjs';
import { runGateCheck } from '../../src/cli/commands/gate.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const hook = join(root, 'scripts', 'persistent-mode.mjs');
const LIST_TOOL = 'mcp__plugin_oh-my-claudecode_t__task_list';
// Gates are read with the switch of gate nodes (OMC_GRAPH_WAITS=1): the hook and the list calls of these tests both read it.
const SWITCHES = { OMC_TASK_LIST: '1', OMC_TASK_LIST_STOP: '1', OMC_GRAPH_WAITS: '1' };
const SLOW = 60_000;
const TODOS = [
  { content: 'Alpha', status: 'completed' },
  { content: 'Beta', status: 'in_progress' },
  { content: 'Gamma', status: 'pending' },
];
const PARTIAL = 'Done with the first part.';

const created: string[] = [];
let calls = 0;

beforeAll(() => {
  process.env.OMC_GRAPH_WAITS = '1';
});

afterAll(() => {
  delete process.env.OMC_GRAPH_WAITS;
});

interface Fixture { project: string; home: string; logs: string; claudeConfigDir: string }

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'task-list-stop-'));
  created.push(dir);
  const project = join(dir, 'project');
  mkdirSync(project, { recursive: true });
  execFileSync('git', ['init'], { cwd: project, stdio: 'pipe' });
  return { project, home: join(dir, 'home'), logs: join(dir, 'logs'), claudeConfigDir: join(dir, 'home', 'claude-config') };
}

afterEach(() => {
  while (created.length) rmSync(created.pop(), { recursive: true, force: true });
});

// One list call of the main thread, saved by the storage library exactly as the PostToolUse hook saves it.
function listCall(f: Fixture, sid: string, toolName: string, toolInput: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  calls += 1;
  L.recordListCall(
    { session_id: sid, tool_name: toolName, tool_input: toolInput, tool_use_id: `tu-${calls}`, ...extra },
    { OMC_TASK_LIST_LOG_DIR: f.logs },
  );
}

// One Stop of the main thread. Switches are the environment switches of the hook; both are on by default.
function stop(f: Fixture, sid: string, opts: { last?: string; stopHookActive?: boolean; switches?: Record<string, string> } = {}) {
  const env: Record<string, string> = { ...process.env } as Record<string, string>;
  for (const name of Object.keys(env)) if (/^(OMC_|DISABLE_OMC|CLAUDE_CODE_TASK_LIST_ID)/.test(name)) delete env[name];
  const input: Record<string, unknown> = { hook_event_name: 'Stop', session_id: sid, cwd: f.project, stop_hook_active: opts.stopHookActive === true };
  if (opts.last !== undefined) input.last_assistant_message = opts.last;
  const stdout = execFileSync(process.execPath, [hook], {
    cwd: f.project,
    input: JSON.stringify(input),
    encoding: 'utf8',
    env: {
      ...env,
      HOME: f.home,
      USERPROFILE: f.home,
      CLAUDE_CONFIG_DIR: f.claudeConfigDir,
      OMC_STATE_DIR: '',
      OMC_PERSISTENT_MODE_TIMEOUT_MS: '3000',
      OMC_TASK_LIST_LOG_DIR: f.logs,
      ...(opts.switches ?? SWITCHES),
    },
    timeout: 20_000,
  });
  return JSON.parse(stdout.trim()) as Record<string, unknown>;
}

function marksOf(f: Fixture, sid: string): { stop?: { updates: number; count: number } } {
  return JSON.parse(readFileSync(join(f.logs, 'marks', `${sid}.json`), 'utf8'));
}

function writeActiveRalph(f: Fixture, sid: string) {
  const statePath = join(f.project, '.omc', 'state', 'sessions', sid, 'ralph-state.json');
  mkdirSync(dirname(statePath), { recursive: true });
  const now = new Date().toISOString();
  writeFileSync(statePath, JSON.stringify({
    active: true, session_id: sid, project_path: f.project, started_at: now, last_checked_at: now,
    iteration: 1, max_iterations: 100, prompt: 'finish tracked work',
  }));
}

describe('task-list Stop reminder', () => {
  it('blocks a Stop with open tasks, numbered as task_list numbers them, and counts the reminder', () => {
    const f = makeFixture();
    const sid = 'stop-first';
    listCall(f, sid, 'TodoWrite', { todos: TODOS });
    const r = stop(f, sid, { last: PARTIAL });
    expect(r.decision).toBe('block');
    for (const part of ['2 open tasks', '(Reminder 1/3)', '2. Beta', '3. Gamma', 'keep working', 'done:[', 'drop:[']) {
      expect(String(r.reason), part).toContain(part);
    }
    expect(marksOf(f, sid).stop?.count).toBe(1);
  }, SLOW);

  it('lets a Stop that re-enters the hook (stop_hook_active) through and does not count it', () => {
    const f = makeFixture();
    const sid = 'stop-reentry';
    listCall(f, sid, 'TodoWrite', { todos: TODOS });
    stop(f, sid, { last: PARTIAL });
    const r = stop(f, sid, { last: PARTIAL, stopHookActive: true });
    expect(r.continue).toBe(true);
    expect(r.decision).toBeUndefined();
    expect(marksOf(f, sid).stop?.count).toBe(1);
  }, SLOW);

  it('reminds at most three times per list version, then releases the Stop', () => {
    const f = makeFixture();
    const sid = 'stop-limit';
    listCall(f, sid, 'TodoWrite', { todos: TODOS });
    expect(String(stop(f, sid, { last: PARTIAL }).reason)).toContain('(Reminder 1/3)');
    expect(String(stop(f, sid, { last: PARTIAL }).reason)).toContain('(Reminder 2/3)');
    expect(String(stop(f, sid, { last: PARTIAL }).reason)).toContain('(Reminder 3/3)');
    const fourth = stop(f, sid, { last: PARTIAL });
    expect(fourth.continue).toBe(true);
    expect(fourth.decision).toBeUndefined();
  }, SLOW);

  it('starts the count again when the list changes', () => {
    const f = makeFixture();
    const sid = 'stop-restart';
    listCall(f, sid, 'TodoWrite', { todos: TODOS });
    for (let i = 0; i < 3; i += 1) stop(f, sid, { last: PARTIAL });
    expect(stop(f, sid, { last: PARTIAL }).continue).toBe(true);
    listCall(f, sid, LIST_TOOL, { done: [2] });
    const r = String(stop(f, sid, { last: PARTIAL }).reason);
    expect(r).toContain('1 open task (Reminder 1/3)');
    expect(r).toContain('3. Gamma');
  }, SLOW);

  it('does not block when the assistant ends with a question, and the count stays', () => {
    const f = makeFixture();
    const sid = 'stop-question';
    listCall(f, sid, 'TodoWrite', { todos: TODOS });
    stop(f, sid, { last: PARTIAL });
    const r = stop(f, sid, { last: 'Which option do you prefer?' });
    expect(r.decision).toBeUndefined();
    expect(r.continue).toBe(true);
    expect(marksOf(f, sid).stop?.count).toBe(1);
  }, SLOW);

  it('needs both switches: with one of them there is no block', () => {
    const f = makeFixture();
    const sid = 'stop-one-switch';
    listCall(f, sid, 'TodoWrite', { todos: TODOS });
    expect(stop(f, sid, { last: PARTIAL, switches: { OMC_TASK_LIST: '1' } }).decision).toBeUndefined();
    expect(stop(f, sid, { last: PARTIAL, switches: { OMC_TASK_LIST_STOP: '1' } }).decision).toBeUndefined();
  }, SLOW);

  it('leaves an active ralph block as it is, with or without the switches', () => {
    const f = makeFixture();
    const sid = 'stop-ralph';
    listCall(f, sid, 'TodoWrite', { todos: TODOS });
    writeActiveRalph(f, sid);
    const without = stop(f, sid, { last: PARTIAL, switches: {} });
    writeActiveRalph(f, sid);
    const withSwitches = stop(f, sid, { last: PARTIAL });
    expect(without.decision).toBe('block');
    expect(withSwitches.decision).toBe(without.decision);
    expect(withSwitches.reason).toBe(without.reason);
  }, SLOW);

  it('does not block when every task is completed or abandoned', () => {
    const f = makeFixture();
    const sid = 'stop-settled';
    listCall(f, sid, 'TodoWrite', { todos: [{ content: 'Alpha', status: 'completed' }, { content: 'Beta', status: 'abandoned' }] });
    const r = stop(f, sid, { last: PARTIAL });
    expect(r.decision).toBeUndefined();
    expect(r.continue).toBe(true);
  }, SLOW);

  it('does not block for an open task with an id that the native task store does not hold', () => {
    const f = makeFixture();
    const sid = 'stop-native';
    listCall(f, sid, 'TaskCreate', { subject: 'Gamma' }, { tool_response: 'Task #1 created successfully: Gamma' });
    const r = stop(f, sid, { last: PARTIAL });
    expect(r.decision).toBeUndefined();
    expect(r.continue).toBe(true);
  }, SLOW);

  it('does not count a task whose gate is not satisfied as open work', () => {
    const f = makeFixture();
    const sid = 'stop-gated';
    listCall(f, sid, LIST_TOOL, {
      items: [
        { content: 'Alpha', status: 'completed' },
        { content: 'Merge', status: 'pending', gate: { type: 'gh_pr', number: 7 } },
      ],
    });
    // `omc gate check --tasks` sees the pull request open: the gate is open, so the task waits for it.
    const open = () => ({ status: 0, stdout: JSON.stringify({ state: 'OPEN', mergedAt: null }), stderr: '' });
    runGateCheck({
      runsRoot: join(f.project, 'runs'),
      ghRunner: open,
      tasksFile: L.listPath(sid, L.MAIN, { OMC_TASK_LIST_LOG_DIR: f.logs }) as string,
    });
    const r = stop(f, sid, { last: PARTIAL });
    expect(r.decision).toBeUndefined();
    expect(r.continue).toBe(true);
  }, SLOW);

  it('still counts an open task without a gate next to a gated one', () => {
    const f = makeFixture();
    const sid = 'stop-gated-open';
    listCall(f, sid, LIST_TOOL, {
      items: [
        { content: 'Merge', status: 'pending', gate: { type: 'gh_pr', number: 7 } },
        { content: 'Write notes', status: 'in_progress' },
      ],
    });
    const open = () => ({ status: 0, stdout: JSON.stringify({ state: 'OPEN', mergedAt: null }), stderr: '' });
    runGateCheck({
      runsRoot: join(f.project, 'runs'),
      ghRunner: open,
      tasksFile: L.listPath(sid, L.MAIN, { OMC_TASK_LIST_LOG_DIR: f.logs }) as string,
    });
    const r = String(stop(f, sid, { last: PARTIAL }).reason);
    expect(r).toContain('1 open task (Reminder 1/3)');
    expect(r).toContain('2. Write notes');
  }, SLOW);

  it('counts a task whose gate failed (a closed pull request, a failed run) as open work', () => {
    const f = makeFixture();
    const sid = 'stop-gate-failed';
    listCall(f, sid, LIST_TOOL, { items: [{ content: 'Merge', status: 'pending', gate: { type: 'gh_pr', number: 7 } }] });
    // `omc gate check --tasks` finds the pull request closed without a merge: the state it writes is 'failed'.
    const closedPr = () => ({ status: 0, stdout: JSON.stringify({ state: 'CLOSED', mergedAt: null }), stderr: '' });
    runGateCheck({
      runsRoot: join(f.project, 'runs'),
      ghRunner: closedPr,
      tasksFile: L.listPath(sid, L.MAIN, { OMC_TASK_LIST_LOG_DIR: f.logs }) as string,
    });
    const r = String(stop(f, sid, { last: PARTIAL }).reason ?? '');
    expect(r).toContain('Reminder 1/3');
  }, SLOW);

  it('counts a GitHub gate that nobody has checked as open work', () => {
    const f = makeFixture();
    const sid = 'stop-gate-unchecked';
    listCall(f, sid, LIST_TOOL, { items: [{ content: 'Merge', status: 'pending', gate: { type: 'gh_pr', number: 7 } }] });
    const r = String(stop(f, sid, { last: PARTIAL }).reason ?? '');
    expect(r).toContain('Reminder 1/3');
  }, SLOW);

  it('counts a task whose gate is satisfied in storage as open work', () => {
    const f = makeFixture();
    const sid = 'stop-gate-satisfied';
    listCall(f, sid, LIST_TOOL, { items: [{ content: 'Merge', status: 'pending', gate: { type: 'gh_pr', number: 7 } }] });
    const merged = () => ({ status: 0, stdout: JSON.stringify({ state: 'MERGED', mergedAt: '2026-12-19T10:00:00Z' }), stderr: '' });
    runGateCheck({
      runsRoot: join(f.project, 'runs'),
      ghRunner: merged,
      tasksFile: L.listPath(sid, L.MAIN, { OMC_TASK_LIST_LOG_DIR: f.logs }) as string,
    });
    const r = String(stop(f, sid, { last: PARTIAL }).reason ?? '');
    expect(r).toContain('Reminder 1/3');
  }, SLOW);

  it('waits for a timer gate whose time lies within the next 24 hours (23 h away)', () => {
    const f = makeFixture();
    const sid = 'stop-gate-timer-23h';
    const until = new Date(Date.now() + 23 * 60 * 60 * 1000).toISOString();
    listCall(f, sid, LIST_TOOL, { items: [{ content: 'Publish', status: 'pending', gate: { type: 'timer', until } }] });
    const r = stop(f, sid, { last: PARTIAL });
    expect(r.decision).toBeUndefined();
    expect(r.continue).toBe(true);
  }, SLOW);

  it('counts a timer gate whose time lies beyond the 24-hour horizon as open work (25 h away)', () => {
    const f = makeFixture();
    const sid = 'stop-gate-timer-25h';
    const until = new Date(Date.now() + 25 * 60 * 60 * 1000).toISOString();
    listCall(f, sid, LIST_TOOL, { items: [{ content: 'Publish', status: 'pending', gate: { type: 'timer', until } }] });
    const r = String(stop(f, sid, { last: PARTIAL }).reason ?? '');
    expect(r).toContain('Reminder 1/3');
  }, SLOW);

  it('counts a timer gate whose time has come without a gate check', () => {
    const f = makeFixture();
    const sid = 'stop-gate-timer';
    listCall(f, sid, LIST_TOOL, { items: [{ content: 'Publish', status: 'pending', gate: { type: 'timer', until: '2020-01-01T00:00:00Z' } }] });
    const r = String(stop(f, sid, { last: PARTIAL }).reason ?? '');
    expect(r).toContain('Reminder 1/3');
  }, SLOW);
});
