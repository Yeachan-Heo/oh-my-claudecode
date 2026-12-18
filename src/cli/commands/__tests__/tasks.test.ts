/**
 * `omc tasks` (src/cli/commands/tasks.ts) over the list storage the hooks write (scripts/lib/jev-task-list.mjs). Every case uses
 * a temporary log directory and Claude Code configuration directory.
 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as L from '../../../../scripts/lib/jev-task-list.mjs';
import { tasksCommand } from '../tasks.js';

const LIST_TOOL = 'mcp__plugin_oh-my-claudecode_t__task_list';

let TMP: string;
let LOGS: string;
let CONFIG: string;
let CWD: string;
let counter = 0;

/** The process environment the command reads with: the switch on, the log directory in the temporary directory. */
const env = () => ({ OMC_TASK_LIST: '1', OMC_TASK_LIST_LOG_DIR: LOGS });
const session = () => `tasks-cli-${process.pid}-${++counter}`;

function saveList(sid: string, items: Array<{ content: string; status: string }>, agentId?: string) {
  return L.recordListCall(
    { session_id: sid, tool_name: LIST_TOOL, tool_input: { items }, ...(agentId ? { agent_id: agentId } : {}) },
    env(),
  );
}

function run(args: Parameters<typeof tasksCommand>[0]) {
  return tasksCommand(args, { cwd: CWD, processEnv: env() });
}

beforeAll(() => {
  TMP = mkdtempSync(join(tmpdir(), 'omc-tasks-cli-'));
});

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});

beforeEach(() => {
  const dir = join(TMP, `case-${++counter}`);
  LOGS = join(dir, 'logs');
  CONFIG = join(dir, 'config');
  CWD = join(dir, 'project');
  mkdirSync(CONFIG, { recursive: true });
  mkdirSync(CWD, { recursive: true });
  vi.stubEnv('CLAUDE_CONFIG_DIR', CONFIG);
  vi.stubEnv('CLAUDE_CODE_TASK_LIST_ID', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('tasksCommand', () => {
  it('prints the lists of a session as JSON, the main thread first', async () => {
    const sid = session();
    saveList(sid, [
      { content: 'Alpha', status: 'completed' },
      { content: 'Beta', status: 'in_progress' },
      { content: 'Gamma', status: 'pending' },
    ]);
    saveList(sid, [{ content: 'Worker one', status: 'pending' }, { content: 'Worker two', status: 'completed' }], 'a1');

    const result = await run({ session: sid, json: true });
    const lists = JSON.parse(result.stdout);

    expect(result.code).toBe(0);
    expect(lists.map((list: { agent: string }) => list.agent)).toEqual(['main', 'a1']);
    expect(lists[0]).toEqual({
      session_id: sid,
      agent: 'main',
      agent_type: null,
      updated: expect.any(String),
      updates: 1,
      items: [
        { content: 'Alpha', status: 'completed' },
        { content: 'Beta', status: 'in_progress' },
        { content: 'Gamma', status: 'pending' },
      ],
    });
    expect(lists[1].items).toHaveLength(2);
  });

  it('without a session, lists the newest session that has a list', async () => {
    const older = session();
    const newer = session();
    saveList(older, [{ content: 'Old', status: 'pending' }]);
    const past = new Date('2020-01-01T00:00:00Z');
    utimesSync(join(LOGS, 'lists', older, 'main.json'), past, past);
    saveList(newer, [{ content: 'New', status: 'pending' }]);

    const lists = JSON.parse((await run({ json: true })).stdout);

    expect(lists.map((list: { session_id: string }) => list.session_id)).toEqual([newer]);
    // The first pending task auto-starts when a task_list call arrives and nothing is in progress.
    expect(lists[0].items).toEqual([{ content: 'New', status: 'in_progress' }]);
  });

  it('prints an empty JSON array and exits 0 when there is no list', async () => {
    expect(await run({ json: true })).toEqual({ code: 0, stdout: '[]' });
    expect(await run({ session: session(), json: true })).toEqual({ code: 0, stdout: '[]' });
  });

  it('restricts the output to one agent with --agent', async () => {
    const sid = session();
    saveList(sid, [{ content: 'Main item', status: 'pending' }]);
    saveList(sid, [{ content: 'Worker one', status: 'pending' }], 'a1');
    saveList(sid, [{ content: 'Worker two', status: 'pending' }], 'a2');

    const lists = JSON.parse((await run({ session: sid, agent: 'a1', json: true })).stdout);

    expect(lists.map((list: { agent: string }) => list.agent)).toEqual(['a1']);
  });

  it('prints a header and one numbered line per item with its status mark in text mode', async () => {
    const sid = session();
    saveList(sid, [
      { content: 'Alpha', status: 'completed' },
      { content: 'Beta', status: 'in_progress' },
      { content: 'Gamma', status: 'pending' },
    ]);

    const result = await run({ session: sid });
    const lines = result.stdout.split('\n');

    expect(result.code).toBe(0);
    expect(lines[0]).toMatch(/^main\s+agent_type: -\s+updated: \S+\s+Tasks 1\/3 done$/);
    expect(lines.slice(1)).toEqual(['  1. [x] Alpha', '  2. [>] Beta', '  3. [ ] Gamma']);
  });

  it('says in text mode that no list is read while OMC_TASK_LIST is not 1', async () => {
    const sid = session();
    saveList(sid, [{ content: 'Hidden', status: 'pending' }]);

    const result = await tasksCommand({ session: sid }, { cwd: CWD, processEnv: { OMC_TASK_LIST_LOG_DIR: LOGS } });

    expect(result).toEqual({ code: 0, stdout: '(no task lists) (OMC_TASK_LIST is not 1, so no list is read)' });
  });

  it('exits 1 with a message for a session id that is not a safe name', async () => {
    const result = await run({ session: '../escape', json: true });

    expect(result.code).toBe(1);
    expect(result.stdout).toContain('../escape');
  });

  it('reads the log directory from the env block of settings.json when the process sets none', async () => {
    const sid = session();
    saveList(sid, [{ content: 'From settings', status: 'pending' }]);
    writeFileSync(join(CONFIG, 'settings.json'), JSON.stringify({ env: { OMC_TASK_LIST_LOG_DIR: LOGS } }));

    const result = await tasksCommand({ session: sid, json: true }, { cwd: CWD, processEnv: { OMC_TASK_LIST: '1' } });
    const lists = JSON.parse(result.stdout);

    expect(result.code).toBe(0);
    expect(lists.map((list: { items: Array<{ content: string }> }) => list.items[0].content)).toEqual(['From settings']);
  });
});
