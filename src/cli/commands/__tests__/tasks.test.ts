/**
 * `omc tasks` (src/cli/commands/tasks.ts) over the list storage the hooks write (scripts/lib/jev-task-list.mjs). Every case uses
 * a temporary log directory and Claude Code configuration directory.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as L from '../../../../scripts/lib/jev-task-list.mjs';
import { tasksCommand, type TasksOptions } from '../tasks.js';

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

function run(options: TasksOptions = {}) {
  return tasksCommand([], { cwd: CWD, processEnv: env(), ...options });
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

  it('without --session, reads the session of CLAUDE_CODE_SESSION_ID and refuses when the variable is not set', async () => {
    const mine = session();
    const other = session();
    saveList(other, [{ content: 'Other', status: 'pending' }]);
    saveList(mine, [{ content: 'Mine', status: 'pending' }]);

    const refused = await run({ json: true });
    expect(refused.code).toBe(1);
    expect(refused.stdout).toContain('--session');

    const lists = JSON.parse((await run({ json: true, processEnv: { ...env(), CLAUDE_CODE_SESSION_ID: mine } })).stdout);

    expect(lists.map((list: { session_id: string }) => list.session_id)).toEqual([mine]);
    expect(lists[0].items).toEqual([{ content: 'Mine', status: 'in_progress' }]); // the first pending task starts when none is in progress
  });

  it('prints an empty JSON array and exits 0 when there is no list', async () => {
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

    const result = await tasksCommand([], { session: sid, cwd: CWD, processEnv: { OMC_TASK_LIST_LOG_DIR: LOGS } });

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

    const result = await tasksCommand([], { session: sid, json: true, cwd: CWD, processEnv: { OMC_TASK_LIST: '1' } });
    const lists = JSON.parse(result.stdout);

    expect(result.code).toBe(0);
    expect(lists.map((list: { items: Array<{ content: string }> }) => list.items[0].content)).toEqual(['From settings']);
  });
});

describe('tasksCommand gated tasks', () => {
  // A gate is read with the switch of gate nodes (OMC_GRAPH_WAITS=1); the rendering names an open gate, a failed one, and shows no block once satisfied.
  it('shows blocked for an open or failed gate and none for a satisfied one', async () => {
    vi.stubEnv('OMC_GRAPH_WAITS', '1');
    const sid = session();
    L.recordListCall(
      {
        session_id: sid,
        tool_name: LIST_TOOL,
        tool_input: {
          items: [
            { content: 'Open merge', status: 'pending', gate: { type: 'gh_pr', number: 7 } },
            { content: 'Failed run', status: 'pending', gate: { type: 'gh_run', id: '42' } },
            { content: 'Done merge', status: 'pending', gate: { type: 'gh_pr', number: 8 } },
          ],
        },
      },
      env(),
    );
    const path = L.listPath(sid, L.MAIN, env()) as string;
    L.setGateStates(path, (gate) => (gate.type === 'gh_run' ? 'failed' : gate.type === 'gh_pr' && gate.number === 8 ? 'satisfied' : undefined), env());

    const text = (await run({ session: sid })).stdout;

    expect(text).toContain('Open merge  blocked: gh_pr');
    expect(text).toContain('Failed run  blocked: gh_run (failed)');
    expect(text).toContain('Done merge');
    expect(text).not.toContain('Done merge  blocked');
  });
});

describe('tasksCommand gated tasks with a timer whose time has come', () => {
  const past = '2020-01-01T00:00:00Z';
  const future = new Date(Date.now() + 3_600_000).toISOString();

  function saveTimers(sid: string) {
    L.recordListCall(
      {
        session_id: sid,
        tool_name: LIST_TOOL,
        tool_input: {
          items: [
            { content: 'Past timer', status: 'pending', gate: { type: 'timer', until: past } },
            { content: 'Future timer', status: 'pending', gate: { type: 'timer', until: future } },
          ],
        },
      },
      env(),
    );
    return L.listPath(sid, L.MAIN, env()) as string;
  }

  it('shows no block for a timer in the past when no state is stored', async () => {
    vi.stubEnv('OMC_GRAPH_WAITS', '1');
    const sid = session();
    saveTimers(sid);

    const text = (await run({ session: sid })).stdout;

    expect(text).toContain('Past timer');
    expect(text).not.toContain('Past timer  blocked');
    expect(text).toContain('Future timer  blocked: timer');
  });

  it('shows no block for a timer in the past whose stored state is open', async () => {
    vi.stubEnv('OMC_GRAPH_WAITS', '1');
    const sid = session();
    const path = saveTimers(sid);
    L.setGateStates(path, () => 'open', env());

    const text = (await run({ session: sid })).stdout;

    expect(text).not.toContain('Past timer  blocked');
    expect(text).toContain('Future timer  blocked: timer');
  });

  it('keeps the failed state of a timer in the past, and blocks only that one', async () => {
    vi.stubEnv('OMC_GRAPH_WAITS', '1');
    const sid = session();
    const path = saveTimers(sid);
    L.setGateStates(path, (gate) => (gate.type === 'timer' && gate.until === past ? 'failed' : 'open'), env());

    const text = (await run({ session: sid })).stdout;

    expect(text).toContain('Past timer  blocked: timer (failed)');
    expect(text).toContain('Future timer  blocked: timer');
  });

  it('shows a task whose timer has no readable time without a block, since the gate is not stored', async () => {
    vi.stubEnv('OMC_GRAPH_WAITS', '1');
    const sid = session();
    L.recordListCall(
      {
        session_id: sid,
        tool_name: LIST_TOOL,
        tool_input: { items: [{ content: 'Bad timer', status: 'pending', gate: { type: 'timer', until: 'tomorrow' } }] },
      },
      env(),
    );

    const text = (await run({ session: sid })).stdout;

    expect(text).toContain('Bad timer');
    expect(text).not.toContain('Bad timer  blocked');
  });
});

describe('tasksCommand edits of the main list (user edits)', () => {
  const seedMain = (sid: string, items: Array<{ content: string; status: string }> = [
    { content: 'Alpha', status: 'in_progress' },
    { content: 'Beta', status: 'pending' },
    { content: 'Gamma', status: 'pending' },
  ]) => saveList(sid, items);
  const edit = (argv: string[], options: TasksOptions = {}) => tasksCommand(argv, { cwd: CWD, processEnv: env(), ...options });
  const mainOf = (sid: string) => L.readList(sid, L.MAIN, env());

  it('drop by number marks the task abandoned, prints the list, and records the edit as the user\'s', async () => {
    const sid = session();
    seedMain(sid);
    const result = await edit(['drop', '2'], { session: sid });

    expect(result.code).toBe(0);
    expect(result.stdout.split('\n').slice(1)).toEqual(['  1. [>] Alpha', '  2. [-] Beta', '  3. [ ] Gamma']);
    expect(mainOf(sid)?.items.map((x) => x.status)).toEqual(['in_progress', 'abandoned', 'pending']);
    expect(mainOf(sid)?.user_edit).toEqual({ ts: expect.any(String) });
  });

  it('done by task text marks that task completed', async () => {
    const sid = session();
    seedMain(sid);
    const result = await edit(['done', 'Beta'], { session: sid });

    expect(result.code).toBe(0);
    expect(mainOf(sid)?.items.map((x) => x.status)).toEqual(['in_progress', 'completed', 'pending']);
  });

  it('a task text of several words is joined from the arguments', async () => {
    const sid = session();
    seedMain(sid, [{ content: 'Write docs now', status: 'pending' }]);
    expect((await edit(['drop', 'Write', 'docs', 'now'], { session: sid })).code).toBe(0);
    expect(mainOf(sid)?.items.map((x) => x.status)).toEqual(['abandoned']);
  });

  it('append adds a pending task at the end of the list', async () => {
    const sid = session();
    seedMain(sid);
    const result = await edit(['append', 'Write', 'docs'], { session: sid });

    expect(result.code).toBe(0);
    expect(mainOf(sid)?.items).toHaveLength(4);
    expect(mainOf(sid)?.items.at(-1)).toEqual({ content: 'Write docs', status: 'pending' });
  });

  it('edits the session of CLAUDE_CODE_SESSION_ID when no --session is given', async () => {
    const sid = session();
    seedMain(sid);
    expect((await edit(['drop', '3'], { processEnv: { ...env(), CLAUDE_CODE_SESSION_ID: sid } })).code).toBe(0);
    expect(mainOf(sid)?.items.map((x) => x.status)).toEqual(['in_progress', 'pending', 'abandoned']);
  });

  it('refuses a number out of the list, with the reason, and changes nothing', async () => {
    const sid = session();
    seedMain(sid);
    const result = await edit(['drop', '9'], { session: sid });

    expect(result).toEqual({ code: 1, stdout: 'Not applied: no task 9 (list has 3)' });
    expect(mainOf(sid)?.user_edit).toBeUndefined();
  });

  it('refuses a task text that is not in the list, and one that matches two tasks', async () => {
    const sid = session();
    seedMain(sid, [{ content: 'Same', status: 'pending' }, { content: 'Same', status: 'pending' }]);

    expect(await edit(['done', 'Nope'], { session: sid })).toEqual({ code: 1, stdout: 'Not applied: no task "Nope"' });
    expect(await edit(['done', 'Same'], { session: sid })).toEqual({ code: 1, stdout: 'Not applied: "Same" matches 2 tasks, use its number' });
    expect(mainOf(sid)?.items.map((x) => x.status)).toEqual(['in_progress', 'pending']);
  });

  it('refuses an append of more than 2000 characters', async () => {
    const sid = session();
    seedMain(sid);
    expect(await edit(['append', 'x'.repeat(2001)], { session: sid })).toEqual({ code: 1, stdout: 'Not applied: the text is longer than 2000 characters' });
  });

  it('refuses an edit with --agent, since no agent would be told about it', async () => {
    const sid = session();
    seedMain(sid);
    expect(await edit(['done', '1'], { session: sid, agent: 'a1' })).toEqual({ code: 1, stdout: 'Only the main list can be edited' });
    expect(mainOf(sid)?.items.map((x) => x.status)).toEqual(['in_progress', 'pending', 'pending']);
  });

  it('refuses an edit while OMC_TASK_LIST is not 1, and when the session has no list', async () => {
    const sid = session();
    seedMain(sid);
    expect(await edit(['done', '1'], { session: sid, processEnv: { OMC_TASK_LIST_LOG_DIR: LOGS } })).toEqual({
      code: 1,
      stdout: 'Not applied: OMC_TASK_LIST is not 1',
    });
    const missing = session();
    expect(await edit(['done', '1'], { session: missing })).toEqual({ code: 1, stdout: `Not applied: no task list in session ${missing}` });
  });

  it('prints the usage for an unknown action or a missing value', async () => {
    const sid = session();
    seedMain(sid);
    for (const argv of [['frob', '1'], ['done'], ['append']]) {
      const result = await edit(argv, { session: sid });
      expect(result.code, argv.join(' ')).toBe(1);
      expect(result.stdout, argv.join(' ')).toMatch(/^Usage: omc tasks/);
    }
  });
});
