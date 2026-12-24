/**
 * `omc tasks start|rm|export|import` (src/cli/commands/tasks.ts): the main list of a session as a TODO.md file, and the edits of the user
 * it takes. Every case uses a temporary log directory and project directory; the switch is on unless a case says otherwise.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as L from '../../../scripts/lib/jev-task-list.mjs';
import { promptNotes } from '../../../scripts/lib/task-list-notes.mjs';
import { tasksCommand, type TasksOptions } from '../commands/tasks.js';

const LIST_TOOL = 'mcp__plugin_oh-my-claudecode_t__task_list';
const NOTICE = 'The user edited the task list';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

let TMP: string;
let LOGS: string;
let CWD: string;
let counter = 0;

const env = () => ({ OMC_TASK_LIST: '1', OMC_TASK_LIST_LOG_DIR: LOGS });
const session = () => `tasks-edit-${process.pid}-${++counter}`;
const todo = () => join(CWD, 'TODO.md');
const mainItems = (sid: string) => L.readList(sid, L.MAIN, env())?.items;
const run = (argv: string[], options: TasksOptions = {}) => tasksCommand(argv, { cwd: CWD, processEnv: env(), settings: {}, ...options });

function saveList(sid: string, items: Array<Record<string, unknown>>) {
  return L.recordListCall({ session_id: sid, tool_name: LIST_TOOL, tool_input: { items } }, env());
}

beforeAll(() => {
  TMP = mkdtempSync(join(tmpdir(), 'omc-tasks-edit-'));
});

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});

beforeEach(() => {
  const dir = join(TMP, `case-${++counter}`);
  LOGS = join(dir, 'logs');
  CWD = join(dir, 'project');
  mkdirSync(CWD, { recursive: true });
});

describe('omc tasks export', () => {
  it('writes TODO.md with one line per task and the mark of its status', async () => {
    const sid = session();
    saveList(sid, [
      { content: 'Alpha', status: 'completed' },
      { content: 'Beta', status: 'in_progress' },
      { content: 'Gamma', status: 'pending' },
    ]);

    const result = await run(['export'], { session: sid });

    expect(result.code).toBe(0);
    expect(readFileSync(todo(), 'utf8')).toBe('- [x] Alpha\n- [~] Beta\n- [ ] Gamma\n');
  });

  it('takes the session from CLAUDE_CODE_SESSION_ID when --session is not given, with the same file', async () => {
    const sid = session();
    saveList(sid, [{ content: 'Alpha', status: 'completed' }, { content: 'Beta', status: 'pending' }]);
    await run(['export'], { session: sid });
    const bySession = readFileSync(todo(), 'utf8');
    rmSync(todo());

    const result = await run(['export'], { processEnv: { ...env(), CLAUDE_CODE_SESSION_ID: sid } });

    expect(result.code).toBe(0);
    expect(readFileSync(todo(), 'utf8')).toBe(bySession);
  });

  it('without --session and without CLAUDE_CODE_SESSION_ID, exits 1 with a sentence about --session and writes nothing', async () => {
    const sid = session();
    saveList(sid, [{ content: 'Alpha', status: 'pending' }]);

    const result = await run(['export']);

    expect(result.code).not.toBe(0);
    expect(result.stdout).toContain('--session');
    expect(existsSync(todo())).toBe(false);
  });

  it('refuses while OMC_TASK_LIST is not 1', async () => {
    const sid = session();
    saveList(sid, [{ content: 'Alpha', status: 'pending' }]);

    const result = await run(['export'], { session: sid, processEnv: { OMC_TASK_LIST_LOG_DIR: LOGS } });

    expect(result.code).toBe(1);
    expect(existsSync(todo())).toBe(false);
  });

  it('writes a heading before each run of tasks of one phase, and an empty heading back to no phase', async () => {
    const sid = session();
    saveList(sid, [
      { content: 'Login', status: 'completed', phase: 'Auth' },
      { content: 'Logout', status: 'in_progress', phase: 'Auth' },
      { content: 'Docs', status: 'pending' },
    ]);

    await run(['export'], { session: sid });

    expect(readFileSync(todo(), 'utf8')).toBe('## Auth\n- [x] Login\n- [~] Logout\n##\n- [ ] Docs\n');
  });

  it('exits 1 when the session has no list', async () => {
    const result = await run(['export'], { session: session() });

    expect(result.code).toBe(1);
    expect(existsSync(todo())).toBe(false);
  });
});

describe('omc tasks import', () => {
  it('replaces the list with the tasks of TODO.md, and the next prompt of the session gets the edit once', async () => {
    const sid = session();
    saveList(sid, [{ content: 'Old', status: 'pending' }]);
    writeFileSync(todo(), '- [ ] One\n- [~] Two\n');

    const result = await run(['import'], { session: sid });

    expect(result.code).toBe(0);
    expect(mainItems(sid)).toEqual([
      { content: 'One', status: 'pending' },
      { content: 'Two', status: 'in_progress' },
    ]);
    const first = await promptNotes({ session_id: sid, cwd: CWD }, 'What is this?', { keywords: 0 }, env());
    expect(first.text.split(NOTICE).length - 1).toBe(1);
    first.commit();
    const second = await promptNotes({ session_id: sid, cwd: CWD }, 'What is this?', { keywords: 0 }, env());
    expect(second.text).toBe('');
  });

  it('refuses a file with more than 50 tasks, and the list stays as it was', async () => {
    const sid = session();
    saveList(sid, [{ content: 'Keep', status: 'pending' }]);
    const before = mainItems(sid);
    writeFileSync(todo(), `${Array.from({ length: 51 }, (_, i) => `- [ ] Task ${i + 1}`).join('\n')}\n`);

    const result = await run(['import'], { session: sid });

    expect(result.code).toBe(1);
    expect(result.stdout).toContain('50');
    expect(mainItems(sid)).toEqual(before);
  });

  it('refuses a task of more than 2000 characters, and the list stays as it was', async () => {
    const sid = session();
    saveList(sid, [{ content: 'Keep', status: 'pending' }]);
    const before = mainItems(sid);
    writeFileSync(todo(), `- [ ] ${'x'.repeat(2001)}\n`);

    expect((await run(['import'], { session: sid })).code).toBe(1);
    expect(mainItems(sid)).toEqual(before);
  });

  it('refuses a line that is neither a task nor a heading, and an empty file, with the line number', async () => {
    const sid = session();
    saveList(sid, [{ content: 'Keep', status: 'pending' }]);
    const before = mainItems(sid);

    writeFileSync(todo(), '- [ ] One\nsome prose\n');
    const prose = await run(['import'], { session: sid });
    expect(prose.code).toBe(1);
    expect(prose.stdout).toContain('line 2');

    writeFileSync(todo(), '## Only a heading\n');
    expect((await run(['import'], { session: sid })).code).toBe(1);
    expect(mainItems(sid)).toEqual(before);
  });

  it('exits 1 when the file does not exist', async () => {
    const sid = session();
    saveList(sid, [{ content: 'Keep', status: 'pending' }]);

    expect((await run(['import'], { session: sid })).code).toBe(1);
  });

  it('after an export and an import of the same file, the list is the same as before the export', async () => {
    const sid = session();
    saveList(sid, [
      { content: 'Login', status: 'completed', phase: 'Auth' },
      { content: 'Logout', status: 'in_progress', phase: 'Auth' },
      { content: 'Docs', status: 'abandoned' },
      { content: 'Ship', status: 'pending', phase: 'Release' },
    ]);
    const before = mainItems(sid);

    expect((await run(['export'], { session: sid })).code).toBe(0);
    expect((await run(['import'], { session: sid })).code).toBe(0);

    expect(mainItems(sid)).toEqual(before);
  });
});

describe('omc tasks start', () => {
  it('starts the task by number and puts the task in progress back to pending', async () => {
    const sid = session();
    saveList(sid, [{ content: 'Alpha', status: 'in_progress' }, { content: 'Beta', status: 'pending' }]);

    const result = await run(['start', '2'], { session: sid });

    expect(result.code).toBe(0);
    expect(mainItems(sid)?.map((x) => x.status)).toEqual(['pending', 'in_progress']);
  });

  it('starts the task named by its text', async () => {
    const sid = session();
    saveList(sid, [{ content: 'Alpha', status: 'in_progress' }, { content: 'Beta', status: 'pending' }]);

    expect((await run(['start', 'Beta'], { session: sid })).code).toBe(0);
    expect(mainItems(sid)?.map((x) => x.status)).toEqual(['pending', 'in_progress']);
  });
});

describe('omc tasks rm', () => {
  it('removes the task by number and prints the list without it', async () => {
    const sid = session();
    saveList(sid, [{ content: 'Alpha', status: 'in_progress' }, { content: 'Beta', status: 'pending' }, { content: 'Gamma', status: 'pending' }]);

    const result = await run(['rm', '2'], { session: sid });

    expect(result.code).toBe(0);
    expect(mainItems(sid)?.map((x) => x.content)).toEqual(['Alpha', 'Gamma']);
    expect(result.stdout.split('\n').slice(1)).toEqual(['  1. [>] Alpha', '  2. [ ] Gamma']);
  });

  it('removes the task named by its text', async () => {
    const sid = session();
    saveList(sid, [{ content: 'Alpha', status: 'in_progress' }, { content: 'Beta', status: 'pending' }]);

    expect((await run(['rm', 'Beta'], { session: sid })).code).toBe(0);
    expect(mainItems(sid)?.map((x) => x.content)).toEqual(['Alpha']);
  });

  it('refuses the removal of the last task, since a list keeps at least one task', async () => {
    const sid = session();
    saveList(sid, [{ content: 'Alpha', status: 'pending' }]);
    const before = mainItems(sid);

    const result = await run(['rm', '1'], { session: sid });

    expect(result.code).toBe(1);
    expect(result.stdout).toContain('at least one task');
    expect(mainItems(sid)).toEqual(before);
  });

  it('refuses a text that matches two tasks, and the list stays as it was', async () => {
    const sid = session();
    saveList(sid, [{ content: 'fix', status: 'pending' }, { content: 'fix', status: 'pending' }, { content: 'other', status: 'pending' }]);
    const before = mainItems(sid);

    const result = await run(['rm', 'fix'], { session: sid });

    expect(result.code).toBe(1);
    expect(mainItems(sid)).toEqual(before);
  });

  it('is refused while OMC_TASK_LIST is not 1', async () => {
    const sid = session();
    saveList(sid, [{ content: 'Alpha', status: 'pending' }, { content: 'Beta', status: 'pending' }]);
    const before = mainItems(sid);

    expect((await run(['rm', '1'], { session: sid, processEnv: { OMC_TASK_LIST_LOG_DIR: LOGS } })).code).toBe(1);
    expect(mainItems(sid)).toEqual(before);
  });
});

describe('plugin registration of the task-list skill', () => {
  const skillPath = join(ROOT, 'skills', 'task-list', 'SKILL.md');

  it('plugin.json registers ./skills/task-list/', () => {
    const plugin = JSON.parse(readFileSync(join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8')) as { skills: string[] };

    expect(plugin.skills).toContain('./skills/task-list/');
  });

  it('SKILL.md is at most 40 lines and does not name the host command /tasks', () => {
    const text = readFileSync(skillPath, 'utf8');

    expect(text.split('\n').length).toBeLessThanOrEqual(40);
    const bare = [...text.matchAll(/\/tasks/g)].filter((m) => !/(omc |:)$/.test(text.slice(0, m.index)));
    expect(bare).toHaveLength(0);
  });
});
