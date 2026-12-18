/**
 * Tests of OMC_JEV_COMPACT_TASK_STATE of hooks/jev-compaction.mjs: the task of a scoring request carries the goal of the session (the first message of the
 * user), the user's words that a hook row does not take, and the open tasks of the history, and no row the host marked as meta. The only fake of the Jev side is
 * the stub of $.http.fetch; the task is read from the first request (run.calls.fetch[0].body.state.task).
 */

import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { describe, expect, it } from 'vitest';

import { ACTIVE_ENV, compactOnce, compactRecord, hostUsage } from './jev-compaction-tail-harness.mjs';

const ON = { ...ACTIVE_ENV, OMC_JEV_COMPACT_TASK_STATE: '1' };
const OFF = { ...ACTIVE_ENV };
const GOAL = 'Zbuduj X. Nie ruszaj vendor/.';
const HOOK = (k) => `Stop hook feedback:\n[RALPH LOOP - ITERATION ${k}/100] Work is NOT done.`;
const owner = (text) => ({ role: 'user', text, toolUses: [] });
const say = (text) => ({ role: 'assistant', text, toolUses: [] });
// A call of `tool` and its result: the result is long, so the compaction has results to score.
const call = (i, tool, input, result = `RESULT-${i} ${'x'.repeat(3000)}`) => [
  { role: 'assistant', text: `Step ${i}.`, toolUses: [{ tool_use_id: `t${i}`, tool, input }] },
  { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `t${i}`, text: result, isError: false }] },
];
const reads = (n, from = 1) => Array.from({ length: n }, (_, k) => call(from + k, 'Read', { file_path: `/work/notes-${from + k}.txt` })).flat();
const todos = (list) => ({ todos: list.map(([content, status]) => ({ content, status, activeForm: content })) });

async function taskOf(messages, env = ON) {
  const run = await compactOnce(messages, { env, usage: hostUsage(150000) }, { trigger: 'manual' });
  return { run, task: run.calls.fetch[0].body.state.task };
}

describe('TASK_STATE: the task of a scoring request', () => {
  it('the switch takes the hook rows out of the last messages and adds the goal and the open tasks', async () => {
    const messages = [
      owner(GOAL), say('Ok.'),
      owner('W2 text.'), say('Ok.'),
      owner('W3 text.'), say('Ok.'),
      owner(HOOK(1)), say('Ok.'),
      owner('W4 text.'), say('Ok.'),
      owner(HOOK(2)), say('Ok.'),
      owner('W5 text.'), say('Ok.'),
      owner(HOOK(3)), say('Ok.'),
      ...call(1, 'TodoWrite', todos([['A', 'in_progress'], ['B', 'completed']]), 'Todos have been modified successfully.'),
      ...reads(10, 2),
      say('Summary: done.'),
    ];
    const { task } = await taskOf(messages);
    expect(task).toEqual([GOAL, 'W3 text.', 'W4 text.', 'W5 text.', 'Open tasks: [in progress] A']);
    expect(task.some((part) => part.startsWith('Stop hook feedback:'))).toBe(false);
    expect(task.join('\n')).not.toContain('B');
    expect(task.reduce((sum, part) => sum + part.length, 0)).toBeLessThanOrEqual(4000);
  });

  it('without the switch the last messages include hook rows, and there is no goal or open task line', async () => {
    const messages = [
      owner(GOAL), say('Ok.'),
      owner('W2 text.'), say('Ok.'),
      owner('W3 text.'), say('Ok.'),
      owner(HOOK(1)), say('Ok.'),
      owner('W4 text.'), say('Ok.'),
      owner(HOOK(2)), say('Ok.'),
      owner('W5 text.'), say('Ok.'),
      owner(HOOK(3)), say('Ok.'),
      ...call(1, 'TodoWrite', todos([['A', 'in_progress'], ['B', 'completed']]), 'Todos have been modified successfully.'),
      ...reads(10, 2),
      say('Summary: done.'),
    ];
    const { task } = await taskOf(messages, OFF);
    expect(task.some((part) => part.startsWith('Stop hook feedback:'))).toBe(true);
    expect(task.some((part) => part.startsWith('Open tasks:'))).toBe(false);
    expect(task.some((part) => part.startsWith(GOAL))).toBe(false);
  });

  it('a goal that is the only owner message of the user is in the task once', async () => {
    const messages = [owner(GOAL), ...reads(10), say('Summary: done.')];
    const { task } = await taskOf(messages);
    expect(task.filter((part) => part.includes('Zbuduj X'))).toHaveLength(1);
  });

  it('a summary that opens the session is no goal, and the open tasks follow the messages', async () => {
    const messages = [
      owner('This session is being continued from a previous conversation. The summary follows.'),
      say('Ok.'),
      owner('W2 text.'), say('Ok.'),
      owner('W3 text.'), say('Ok.'),
      owner('W4 text.'), say('Ok.'),
      owner('W5 text.'), say('Ok.'),
      ...call(1, 'TaskCreate', { subject: 'Ship the parser' }, 'Task #1 created successfully: Ship the parser'),
      ...reads(10, 2),
      say('Summary: done.'),
    ];
    const { task } = await taskOf(messages);
    expect(task).toEqual(['W3 text.', 'W4 text.', 'W5 text.', 'Open tasks: [pending] Ship the parser']);
  });

  it('TaskCreate and TaskUpdate: a completed task leaves the line, the last open task ends it', async () => {
    const messages = [
      owner(GOAL), say('Ok.'),
      ...call(1, 'TaskCreate', { subject: 'A' }, 'Task #1 created successfully: A'),
      ...call(2, 'TaskCreate', { subject: 'B' }, 'Task #2 created successfully: B'),
      ...call(3, 'TaskUpdate', { taskId: '1', status: 'completed' }, 'Updated task #1 status'),
      ...reads(10, 4),
      say('Summary: done.'),
    ];
    const { task } = await taskOf(messages);
    expect(task.at(-1)).toBe('Open tasks: [pending] B');
    expect(task.filter((part) => part.startsWith('Open tasks:'))).toHaveLength(1);
  });

  it('the newest row that is marked meta gives no words to the task', async () => {
    const messages = [
      owner(GOAL), say('Ok.'),
      owner('W2 text.'), say('Ok.'),
      owner('W3 text.'), say('Ok.'),
      ...reads(10, 1),
      { role: 'user', text: 'META NOTE: harness text that is no words of the user.', isMeta: true, toolUses: [] },
      say('Summary: done.'),
    ];
    const { task } = await taskOf(messages);
    expect(task.join('\n')).not.toContain('META NOTE');
    expect(task).toContain('W3 text.');
  });

  it('the goal and the open tasks stay out of the mentions, so the record counts the same with and without the switch', async () => {
    const messages = [
      owner(`Check notes-1.txt first. ${'Context. '.repeat(20)}`), say('Ok.'),
      owner('W2 text.'), say('Ok.'),
      owner('W3 text.'), say('Ok.'),
      owner('W4 text.'), say('Ok.'),
      ...reads(10, 1),
      say('Summary: done.'),
    ];
    const withSwitch = await compactOnce(messages, { env: ON, usage: hostUsage(150000) }, { trigger: 'manual' });
    const without = await compactOnce(messages, { env: OFF, usage: hostUsage(150000) }, { trigger: 'manual' });
    expect(compactRecord(withSwitch)).toHaveProperty('mentioned');
    expect(compactRecord(withSwitch).mentioned).toBe(compactRecord(without).mentioned);
  });

  it('the goal and the open task line are cut to their budgets', async () => {
    const longGoal = `${GOAL} ${'g'.repeat(2000)}`;
    const subjects = Array.from({ length: 12 }, (_, k) => `${k}`.repeat(200));
    const messages = [
      owner(longGoal), say('Ok.'),
      owner('W2 text.'), say('Ok.'),
      owner('W3 text.'), say('Ok.'),
      owner('W4 text.'), say('Ok.'),
      ...subjects.flatMap((subject, k) => call(k + 1, 'TaskCreate', { subject }, `Task #${k + 1} created successfully: ${subject}`)),
      ...reads(10, 20),
      say('Summary: done.'),
    ];
    const { task } = await taskOf(messages);
    expect(task[0]).toBe(longGoal.slice(0, 800));
    expect(task.at(-1).startsWith('Open tasks: ')).toBe(true);
    expect(task.at(-1)).toHaveLength(400);
  });
});

describe('TASK_STATE: the source', () => {
  it('every userTask call reads the prefixes of the task state, none of them the plain list', () => {
    const source = readFileSync(new URL('../../hooks/jev-compaction.mjs', import.meta.url), 'utf8');
    const calls = source.split('\n').filter((line) => line.includes('userTask(messages') && !line.includes('function '));
    expect(calls).toHaveLength(3);
    for (const line of calls) {
      expect(line).toContain('taskPrefixesOf(cfg)');
      expect(line).not.toContain('cfg.notUserPrefixes');
    }
  });
});
