import { describe, expect, it } from 'vitest';

import { groupsDigest, messageGroups } from '../../scripts/lib/message-groups.mjs';

const user = (text) => ({ role: 'user', text, toolUses: [], toolResults: [] });
const assistant = (text, toolUses = []) => ({ role: 'assistant', text, toolUses, toolResults: [] });
const results = (...pairs) => ({ role: 'user', text: '', toolUses: [], toolResults: pairs.map(([tool_use_id, text]) => ({ tool_use_id, text, isError: false })) });
const call = (tool_use_id) => ({ tool_use_id, tool: 'Bash', input: { command: 'ls' } });

describe('messageGroups', () => {
  it('returns one group per user row with text, up to the row before the next one', () => {
    const rows = [
      user('Task A'),
      assistant('step', [call('t1')]),
      results(['t1', 'listing']),
      user('Second question'),
      assistant('answer'),
      user('Third question'),
      assistant('checking', [call('t2')]),
      results(['t2', 'output']),
      user('Fourth question'),
      assistant('done'),
    ];
    const groups = messageGroups(rows);
    expect(groups).toHaveLength(4);
    expect(groups.map((g) => [g.id, g.from, g.to])).toEqual([[1, 0, 2], [2, 3, 4], [3, 5, 7], [4, 8, 9]]);
    expect(groups[1].preview).toBe('Second question');
    expect(groups[1].chars).toBe('Second question'.length + 'answer'.length);
  });

  it('a row that holds only tool results does not open a group and stays with the group of its call', () => {
    const rows = [user('Only task'), assistant('run', [call('t1')]), results(['t1', 'ok'])];
    const groups = messageGroups(rows);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ from: 0, to: 2, kind: 'locked' });
  });

  it('a result row that also carries text (a host reminder, or one an earlier compaction left) does not open a group', () => {
    const withText = { role: 'user', text: 'Result note\n<system-reminder id="jev-1">kept</system-reminder>', toolUses: [], toolResults: [{ tool_use_id: 't1', text: 'ok', isError: false }] };
    const rows = [user('first'), assistant('a'), user('second'), assistant('run', [call('t1')]), withText, user('third'), assistant('end')];
    const groups = messageGroups(rows);
    expect(groups.map((g) => [g.from, g.to, g.kind, g.preview])).toEqual([[0, 1, 'locked', 'first'], [2, 4, 'free', 'second'], [5, 6, 'locked', 'third']]);
  });

  it('a group with a tool_use that has no result in the same group is locked', () => {
    const rows = [
      user('first'),
      user('second'),
      assistant('waiting', [call('t5')]),
      user('third'),
      assistant('ok'),
      user('fourth'),
      assistant('end'),
    ];
    const groups = messageGroups(rows);
    expect(groups.map((g) => g.kind)).toEqual(['locked', 'locked', 'free', 'locked']);
  });

  it('a call and its result in different groups lock both groups', () => {
    const rows = [
      user('first'),
      assistant('run', [call('t1')]),
      user('second'),
      results(['t1', 'ok']),
      user('third'),
      assistant('ok'),
      user('fourth'),
      assistant('end'),
    ];
    const groups = messageGroups(rows);
    expect(groups.map((g) => g.kind)).toEqual(['locked', 'locked', 'free', 'locked']);
  });

  it('the group that holds the first row is locked, and so is the last group', () => {
    const rows = [user('one'), assistant('a'), user('two'), assistant('b'), user('three'), assistant('c')];
    expect(messageGroups(rows).map((g) => g.kind)).toEqual(['locked', 'free', 'locked']);
  });

  it('the preview is one line of at most 80 characters', () => {
    const rows = [user('line one\n\n  line   two ' + 'x'.repeat(200)), assistant('a')];
    const [group] = messageGroups(rows);
    expect(group.preview).toBe(`line one line two ${'x'.repeat(200)}`.slice(0, 80));
    expect(group.preview).not.toMatch(/\s{2}|\n/);
  });
});

describe('groupsDigest', () => {
  const rows = [user('A'), assistant('a'), user('B'), assistant('b'), user('C'), assistant('c')];

  it('is a SHA-256 hex string that is the same for the same groups', async () => {
    expect(await groupsDigest(messageGroups(rows))).toMatch(/^[0-9a-f]{64}$/);
    expect(await groupsDigest(messageGroups(rows))).toBe(await groupsDigest(messageGroups([...rows])));
  });

  it('changes when a group is appended or a preview changes', async () => {
    const base = await groupsDigest(messageGroups(rows));
    expect(await groupsDigest(messageGroups([...rows, user('D'), assistant('d')]))).not.toBe(base);
    expect(await groupsDigest(messageGroups([user('A changed'), ...rows.slice(1)]))).not.toBe(base);
  });
});
