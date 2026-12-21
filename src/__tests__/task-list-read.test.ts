/**
 * The HUD's reader of the task list of an agent (src/lib/task-list-read.ts) over the storage the hooks write
 * (scripts/lib/jev-task-list.mjs). Every case uses a temporary log directory and Claude Code configuration directory.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as L from '../../scripts/lib/jev-task-list.mjs';
import { createCompactCheckpoint } from '../hooks/pre-compact/index.js';
import { renderTodos, renderTodosWithCurrent } from '../hud/elements/todos.js';
import {
  hudTodos,
  listSessionKeys,
  newestListSession,
  openListItems,
  readAgentList,
  taskListEnv,
} from '../lib/task-list-read.js';

const LIST_TOOL = 'mcp__plugin_oh-my-claudecode_t__task_list';
const ANSI = /\x1b\[[0-9;]*m/g;

let TMP: string;
let LOGS: string;
let CONFIG: string;
let CWD: string;
let counter = 0;

/** The environment the list hook writes with: the switch on, the log directory in the temporary directory. */
const writerEnv = () => ({ OMC_TASK_LIST: '1', OMC_TASK_LIST_LOG_DIR: LOGS });
const session = () => `task-list-read-${process.pid}-${++counter}`;

function saveList(sid: string, items: Array<{ content: string; status: string }>, agentId?: string) {
  return L.recordListCall(
    { session_id: sid, tool_name: LIST_TOOL, tool_input: { items }, ...(agentId ? { agent_id: agentId } : {}) },
    writerEnv(),
  );
}

beforeAll(() => {
  TMP = mkdtempSync(join(tmpdir(), 'omc-task-list-read-'));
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

describe('abandoned tasks in the HUD', () => {
  it('a dropped task is not counted: the HUD shows the working task of the open ones', async () => {
    const sid = session();
    saveList(sid, [
      { content: 'Alpha', status: 'in_progress' },
      { content: 'Beta', status: 'pending' },
    ]);
    L.recordListCall({ session_id: sid, tool_name: LIST_TOOL, tool_input: { drop: [1] } }, writerEnv());

    const record = await readAgentList(CWD, sid, 'main', { OMC_TASK_LIST: '1', OMC_TASK_LIST_LOG_DIR: LOGS });

    expect(record?.items.map((item) => item.status)).toEqual(['abandoned', 'in_progress']);
    expect(renderTodosWithCurrent(record?.items ?? [])?.replace(ANSI, '')).toBe('todos:0/1 (working: Beta)');
    expect(renderTodos(record?.items ?? [])?.replace(ANSI, '')).toBe('todos:0/1');
  });

  it('a list of abandoned tasks alone is shown as nothing', async () => {
    const sid = session();
    saveList(sid, [{ content: 'Alpha', status: 'abandoned' }]);

    const record = await readAgentList(CWD, sid, 'main', { OMC_TASK_LIST: '1', OMC_TASK_LIST_LOG_DIR: LOGS });

    expect(renderTodosWithCurrent(record?.items ?? [])).toBeNull();
    expect(renderTodos(record?.items ?? [])).toBeNull();
  });
});

describe('readAgentList', () => {
  it('reads the list a list call saved, and the HUD renders it with the working item', async () => {
    const sid = session();
    saveList(sid, [
      { content: 'Alpha', status: 'completed' },
      { content: 'Beta', status: 'in_progress' },
      { content: 'Gamma', status: 'pending' },
    ]);

    const record = await readAgentList(CWD, sid, 'main', { OMC_TASK_LIST: '1', OMC_TASK_LIST_LOG_DIR: LOGS });

    expect(record?.items).toHaveLength(3);
    expect(renderTodosWithCurrent(record?.items ?? [])?.replace(ANSI, '')).toBe('todos:1/3 (working: Beta)');
  });

  it('returns null without the switch, and does not read the list', async () => {
    const sid = session();
    saveList(sid, [{ content: 'Alpha', status: 'pending' }]);
    expect(L.readList(sid, 'main', { OMC_TASK_LIST_LOG_DIR: LOGS })).not.toBeNull();

    expect(await readAgentList(CWD, sid, 'main', { OMC_TASK_LIST_LOG_DIR: LOGS })).toBeNull();
    expect(await readAgentList(CWD, sid, 'main', { OMC_TASK_LIST: '0', OMC_TASK_LIST_LOG_DIR: LOGS })).toBeNull();
  });

  it('does not migrate legacy lists while the switch is off and tolerates a file at the normalized root', async () => {
    execFileSync('git', ['init', '-q', CWD]);
    const subdir = join(CWD, 'packages', 'app');
    const sid = session();
    L.recordListCall(
      { session_id: sid, tool_name: LIST_TOOL, tool_input: { items: [{ content: 'Legacy task', status: 'pending' }] } },
      { OMC_TASK_LIST: '1', OMC_TASK_LIST_LOG_DIR: join(subdir, '.omc', 'state', 'task-list') },
    );
    writeFileSync(join(CWD, '.omc'), 'not a directory');

    const env = taskListEnv(subdir, {});
    expect(env.OMC_TASK_LIST).toBeUndefined();
    await expect(readAgentList(subdir, sid, 'main', env)).resolves.toBeNull();
    await expect(hudTodos([], subdir, sid, null, {})).resolves.toEqual([]);
  });

  it('finds the log directory and the switch in the env block of settings.json when the process sets neither', async () => {
    const sid = session();
    saveList(sid, [{ content: 'From settings', status: 'pending' }]);
    writeFileSync(join(CONFIG, 'settings.json'), JSON.stringify({ env: { OMC_TASK_LIST: '1', OMC_TASK_LIST_LOG_DIR: LOGS } }));

    const env = taskListEnv(CWD, {});

    expect(env.OMC_TASK_LIST).toBe('1');
    expect(env.OMC_TASK_LIST_LOG_DIR).toBe(LOGS);
    expect((await readAgentList(CWD, sid, 'main', env))?.items.map((item) => item.content)).toEqual(['From settings']);
  });

  it('keeps the process value over the settings value when both are set', () => {
    writeFileSync(join(CONFIG, 'settings.json'), JSON.stringify({ env: { OMC_TASK_LIST_LOG_DIR: join(TMP, 'other') } }));

    expect(taskListEnv(CWD, { OMC_TASK_LIST_LOG_DIR: LOGS }).OMC_TASK_LIST_LOG_DIR).toBe(LOGS);
  });

  it('resolves the default log directory the way the hooks do', async () => {
    execFileSync('git', ['init', '-q', CWD]);
    const processEnv = { OMC_TASK_LIST: '1' };

    const hookEnv = await L.hookEnv({ cwd: CWD }, processEnv);

    expect(hookEnv.OMC_TASK_LIST_LOG_DIR).toEqual(expect.any(String));
    expect(taskListEnv(CWD, processEnv).OMC_TASK_LIST_LOG_DIR).toBe(hookEnv.OMC_TASK_LIST_LOG_DIR);
  });

  it('resolves the same default log directory from a git subdirectory as the hooks do', async () => {
    execFileSync('git', ['init', '-q', CWD]);
    const subdir = join(CWD, 'packages', 'app');
    mkdirSync(subdir, { recursive: true });
    const processEnv = { OMC_TASK_LIST: '1' };

    const hookEnv = await L.hookEnv({ cwd: subdir }, processEnv);

    expect(taskListEnv(subdir, processEnv).OMC_TASK_LIST_LOG_DIR).toBe(hookEnv.OMC_TASK_LIST_LOG_DIR);
    expect(taskListEnv(subdir, processEnv).OMC_TASK_LIST_LOG_DIR).toBe(join(CWD, '.omc', 'state', 'task-list'));
  });

  it('migrates task lists saved under a legacy subdirectory state root', async () => {
    execFileSync('git', ['init', '-q', CWD]);
    const subdir = join(CWD, 'packages', 'app');
    mkdirSync(subdir, { recursive: true });
    const sid = session();
    L.recordListCall(
      { session_id: sid, tool_name: LIST_TOOL, tool_input: { items: [{ content: 'Legacy task', status: 'pending' }] } },
      { OMC_TASK_LIST: '1', OMC_TASK_LIST_LOG_DIR: join(subdir, '.omc', 'state', 'task-list') },
    );

    const env = taskListEnv(subdir, { OMC_TASK_LIST: '1' });
    const record = await readAgentList(subdir, sid, 'main', env);
    expect(record?.items.map((item) => item.content)).toEqual(['Legacy task']);
    L.recordListCall({ session_id: sid, tool_name: LIST_TOOL, tool_input: { done: [1] } }, env);
    expect((await readAgentList(subdir, sid, 'main', env))?.items[0]?.status).toBe('completed');
  });

  it('does not let a legacy task-list journal roll back a newer normalized list', async () => {
    execFileSync('git', ['init', '-q', CWD]);
    const subdir = join(CWD, 'packages', 'app');
    mkdirSync(subdir, { recursive: true });
    const sid = session();
    const env = taskListEnv(subdir, { OMC_TASK_LIST: '1' });
    L.recordListCall(
      { session_id: sid, tool_name: LIST_TOOL, tool_input: { items: [{ content: 'New task', status: 'pending' }] } },
      env,
    );
    const legacySessionDir = join(subdir, '.omc', 'state', 'task-list', sid);
    const legacyEventsDir = join(legacySessionDir, 'main.events');
    mkdirSync(legacyEventsDir, { recursive: true });
    const oldMs = Date.now() - 60_000;
    writeFileSync(
      join(legacyEventsDir, `${String(oldMs).padStart(13, '0')}-00000000000000000001-1-deadbeef.json`),
      JSON.stringify({
        ts: new Date(oldMs).toISOString(),
        pid: 1,
        id: 'deadbeef',
        session_id: sid,
        tool_name: LIST_TOOL,
        tool_input: { items: [{ content: 'Stale task', status: 'pending' }] },
      }),
    );

    const record = await readAgentList(subdir, sid, 'main', env);
    expect(record?.items.map((item) => item.content)).toEqual(['New task']);
    const syncList = (L as unknown as { syncList: (sessionId: string, key: string, listEnv: NodeJS.ProcessEnv) => unknown }).syncList;
    syncList(sid, 'main', env);
    expect((await readAgentList(subdir, sid, 'main', env))?.items.map((item) => item.content)).toEqual(['New task']);
  });

  it('migrates a legacy journal-only task list before editing', async () => {
    execFileSync('git', ['init', '-q', CWD]);
    const subdir = join(CWD, 'packages', 'app');
    const sid = session();
    const legacyEventsDir = join(subdir, '.omc', 'state', 'task-list', 'lists', sid, 'main.events');
    mkdirSync(legacyEventsDir, { recursive: true });
    const now = Date.now();
    writeFileSync(
      join(legacyEventsDir, `${String(now).padStart(13, '0')}-00000000000000000001-1-deadbeef.json`),
      JSON.stringify({
        ts: new Date(now).toISOString(),
        pid: 1,
        id: 'deadbeef',
        session_id: sid,
        tool_name: LIST_TOOL,
        tool_input: { items: [{ content: 'Journal-only task', status: 'pending' }] },
      }),
    );

    const env = taskListEnv(subdir, { OMC_TASK_LIST: '1' });
    const record = await readAgentList(subdir, sid, 'main', env);
    expect(record?.items.map((item) => item.content)).toEqual(['Journal-only task']);
    L.recordListCall({ session_id: sid, tool_name: LIST_TOOL, tool_input: { done: [1] } }, env);
    expect((await readAgentList(subdir, sid, 'main', env))?.items[0]?.status).toBe('completed');
  });
});

describe('hudTodos', () => {
  it('uses the transcript todos when there are some, and the list only when there are none', async () => {
    const sid = session();
    saveList(sid, [{ content: 'From list', status: 'pending' }]);
    const processEnv = { OMC_TASK_LIST: '1', OMC_TASK_LIST_LOG_DIR: LOGS };

    const fromTranscript = [{ content: 'From transcript', status: 'in_progress' as const }];
    expect(await hudTodos(fromTranscript, CWD, sid, null, processEnv)).toEqual(fromTranscript);
    // The list call auto-starts the first pending task, so it is in progress.
    expect(await hudTodos([], CWD, sid, null, processEnv)).toEqual([{ content: 'From list', status: 'in_progress' }]);
    expect(await hudTodos([], CWD, null, null, processEnv)).toEqual([]);
  });
});

describe('openListItems', () => {
  it('keeps the items without a task id that are pending or in progress, and the items with one only while the task is incomplete', () => {
    const sid = session();
    const tasks = join(CONFIG, 'tasks', sid);
    mkdirSync(tasks, { recursive: true });
    writeFileSync(join(tasks, '1.json'), JSON.stringify({ id: '1', subject: 'Open task', status: 'pending' }));
    writeFileSync(join(tasks, '2.json'), JSON.stringify({ id: '2', subject: 'Done task', status: 'completed' }));

    const record = {
      items: [
        { content: 'Done', status: 'completed' as const },
        { content: 'Plain pending', status: 'pending' as const },
        { content: 'Plain working', status: 'in_progress' as const },
        { id: '1', content: 'Open task', status: 'in_progress' as const },
        { id: '2', content: 'Done task', status: 'pending' as const },
        { id: '3', content: 'Deleted task', status: 'pending' as const },
      ],
    };

    expect(openListItems(record, sid).map((item) => item.content)).toEqual(['Plain pending', 'Plain working', 'Open task']);
    expect(openListItems(null, sid)).toEqual([]);
  });
});

describe('todo summary of the compact checkpoint', () => {
  const todoSummary = async (sid: string) => (await createCompactCheckpoint(CWD, 'auto', sid)).todo_summary;
  const writeNativeTask = (sid: string, id: string, status: string) => {
    const dir = join(CONFIG, 'tasks', sid);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, subject: `Task ${id}`, status }));
  };

  it('counts the list items without a task id, and the native tasks, when the switch is on', async () => {
    vi.stubEnv('OMC_TASK_LIST', '1');
    vi.stubEnv('OMC_TASK_LIST_LOG_DIR', LOGS);
    const sid = session();
    saveList(sid, [
      { content: 'Alpha', status: 'completed' },
      { content: 'Beta', status: 'in_progress' },
      { content: 'Gamma', status: 'pending' },
      { content: 'Delta', status: 'pending' },
    ]);

    expect(await todoSummary(sid)).toEqual({ pending: 2, in_progress: 1, completed: 1 });
  });

  it('counts the native tasks without the switch: completed ones, and pending or in progress ones that are incomplete', async () => {
    vi.stubEnv('OMC_TASK_LIST', '');
    const sid = session();
    writeNativeTask(sid, '1', 'pending');
    writeNativeTask(sid, '2', 'completed');
    writeNativeTask(sid, '3', 'deleted');

    expect(await todoSummary(sid)).toEqual({ pending: 1, in_progress: 0, completed: 1 });
  });

  it('counts a task once when the list has a mirror of it (an item with a task id) and the native store has the task', async () => {
    vi.stubEnv('OMC_TASK_LIST', '1');
    vi.stubEnv('OMC_TASK_LIST_LOG_DIR', LOGS);
    const sid = session();
    L.recordListCall(
      { session_id: sid, tool_name: 'TaskCreate', tool_input: { subject: 'Task 1' }, tool_response: 'Task #1 created successfully: Task 1' },
      writerEnv(),
    );
    writeNativeTask(sid, '1', 'pending');

    expect(await todoSummary(sid)).toEqual({ pending: 1, in_progress: 0, completed: 0 });
  });

  it('keeps the old todos.json count when the lists and the native store have no task', async () => {
    vi.stubEnv('OMC_TASK_LIST', '1');
    vi.stubEnv('OMC_TASK_LIST_LOG_DIR', LOGS);
    mkdirSync(join(CWD, '.claude'), { recursive: true });
    writeFileSync(
      join(CWD, '.claude', 'todos.json'),
      JSON.stringify([{ status: 'pending' }, { status: 'completed' }]),
    );

    expect(await todoSummary(session())).toEqual({ pending: 1, in_progress: 0, completed: 1 });
  });
});

describe('listSessionKeys and newestListSession', () => {
  it('lists the keys of the lists of a session, and names the session whose list changed last', async () => {
    const older = session();
    const newer = session();
    saveList(older, [{ content: 'Old', status: 'pending' }]);
    const past = new Date('2020-01-01T00:00:00Z');
    utimesSync(join(LOGS, 'lists', older, 'main.json'), past, past);
    saveList(newer, [{ content: 'Main', status: 'pending' }]);
    saveList(newer, [{ content: 'Worker', status: 'pending' }], 'worker-1');

    expect((await listSessionKeys(newer, writerEnv())).sort()).toEqual(['main', 'worker-1']);
    expect(await listSessionKeys('no-such-session', writerEnv())).toEqual([]);
    expect(await listSessionKeys('../escape', writerEnv())).toEqual([]);
    expect(await newestListSession(writerEnv())).toBe(newer);
    expect(await newestListSession({ OMC_TASK_LIST_LOG_DIR: join(LOGS, 'empty') })).toBeNull();
  });
});

describe('listSessionKeys', () => {
  it('lists the keys of the lists of a session, and no key for a session without a list or an unsafe id', async () => {
    const sid = session();
    saveList(sid, [{ content: 'Main', status: 'pending' }]);
    saveList(sid, [{ content: 'Worker', status: 'pending' }], 'worker-1');

    expect((await listSessionKeys(sid, writerEnv())).sort()).toEqual(['main', 'worker-1']);
    expect(await listSessionKeys('no-such-session', writerEnv())).toEqual([]);
    expect(await listSessionKeys('../escape', writerEnv())).toEqual([]);
  });
});
