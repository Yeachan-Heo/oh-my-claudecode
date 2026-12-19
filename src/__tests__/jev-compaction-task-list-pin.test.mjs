/**
 * Tests of the task list of hooks/jev-compaction.mjs: the calls of the task_list tool are a task list (as update_plan is), so they stay whole.
 */

import { describe, expect, it } from 'vitest';

import { ACTIVE_ENV, compactOnce, textsOf, withRows } from './jev-compaction-tail-harness.mjs';

const TOOL = 'mcp__plugin_oh-my-claudecode_t__task_list';
const LIST_RESULT = `List: 2 items. ${'l'.repeat(3000)}`;
const ADVANCE_RESULT = `Item 1 done. ${'a'.repeat(3000)}`;
// One call and its result, as two rows.
const pair = (id, input, text) => [
  { role: 'assistant', text: '', toolUses: [{ tool_use_id: id, tool: TOOL, input }] },
  { role: 'user', text: '', toolResults: [{ tool_use_id: id, text, isError: false }] },
];
// The first message, then the two calls of the task list, then the rest of a conversation of 30 calls. Jev scores every result 0.
const messages = () => withRows([
  ...pair('list', { items: [{ content: 'write tests', status: 'pending' }, { content: 'ship', status: 'pending' }] }, LIST_RESULT),
  ...pair('advance', { advance: true }, ADVANCE_RESULT),
], 30);

describe('task list: the calls of task_list stay whole', () => {
  it('keeps both calls and both results of task_list in full, and writes no trace of them', async () => {
    const run = await compactOnce(messages(), { env: ACTIVE_ENV });
    const uses = run.out.messages.flatMap((m) => m.toolUses || []);
    const results = run.out.messages.flatMap((m) => m.toolResults || []);
    expect(uses.filter((u) => u.tool === TOOL).map((u) => u.tool_use_id)).toEqual(['list', 'advance']);
    expect(results.find((r) => r.tool_use_id === 'list')?.text).toBe(LIST_RESULT);
    expect(results.find((r) => r.tool_use_id === 'advance')?.text).toBe(ADVANCE_RESULT);
    expect(textsOf(run)).not.toContain(`[compacted] ${TOOL}(`);
    expect(textsOf(run)).toContain('Summary: done.');
  });
});
