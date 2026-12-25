/**
 * Labels of the tool steps (OMC_STEP_LABELS=1). The first request of a step after the tool calls of the step before names those calls
 * in one line, which the host draws as a row of the transcript. Off unless the switch is 1; nothing is requested for a subagent's loop.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MATCHERS, load } from './jev-compaction-tail-harness.mjs';
import { stepLabelsForTests } from '../../hooks/jev-compaction.mjs';
import { STEP_LABEL_MAX_CHARS, STEP_LABEL_MAX_PER_SESSION, STEP_LABEL_MIN_GAP_MS, stepBatchOf, stepLabelOf, stepLabelPrompt } from '../../scripts/lib/omc-compaction-extras.mjs';
import { ACTIVE_ENV, fakeDollar } from './jev-compaction-tail-harness.mjs';

const ON = { ...ACTIVE_ENV, OMC_STEP_LABELS: '1' };
const ANSWER = 'Fix flaky parser test';

const call = (id, tool, input) => ({ tool_use_id: id, tool, input });
const toolStep = (...uses) => ({ role: 'assistant', text: '', toolUses: uses });
const toolResults = (...results) => ({ role: 'user', text: '', toolUses: [], toolResults: results });
const result = (id, text) => ({ tool_use_id: id, text, isError: false });

// The calls of the step before the request: three of them, then two (the second batch ends the transcript).
const BATCH3 = [
  toolStep(call('a1', 'Bash', { command: 'npx vitest run parser' }), call('a2', 'Read', { file_path: 'src/parser.ts' }), call('a3', 'Grep', { pattern: 'flaky' })),
  toolResults(result('a1', 'FAIL parser flaky'), result('a2', 'export function parse'), result('a3', '3 matches')),
];
const BATCH2 = [
  toolStep(call('b1', 'Bash', { command: 'git status' }), call('b2', 'Read', { file_path: 'README.md' })),
  toolResults(result('b1', 'nothing to commit'), result('b2', '# Readme')),
];

const first = { role: 'user', text: 'Fix the parser test.', toolUses: [] };
const at = (index, extra = {}) => Object.freeze({ turnId: 'turn-1', index, model: 'sonnet', messageCount: 0, ...extra });
async function* nextStep() {
  yield* [];
  return { usage: { input_tokens: 10 } };
}
// Moves the clock the module reads (Date) on; the requests here are answered at once.
const later = (ms) => vi.setSystemTime(Date.now() + ms);

// Runs the turn.step chain of the module the way the host does: the hook is a generator, drained to its result.
async function turnStep(handlers, fake, e) {
  const gen = handlers['turn.step'](fake.$, e, nextStep);
  let r;
  do r = await gen.next(); while (!r.done);
  return r.value;
}

// The requests a test keeps open: released with an unanswered reply in afterEach.
let released = [];
async function settled() {
  await stepLabelsForTests.settled();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-18T12:00:00Z'));
  released = [];
});

afterEach(async () => {
  for (const resolve of released) resolve({ isAnswered: false, reason: 'test ended' });
  await settled();
  vi.useRealTimers();
});

describe('stepBatchOf: the calls of the step before, with their results', () => {
  it('takes the last tool calls and the results that follow them, and nothing when no call came before', () => {
    expect(stepBatchOf([first], [-1])).toEqual([]);
    expect(stepBatchOf([first, ...BATCH3, ...BATCH2], [-1, 0, -1, 1, -1])).toEqual([
      { tool: 'Bash', fields: 'command: git status', result: 'nothing to commit' },
      { tool: 'Read', fields: 'file_path: README.md', result: '# Readme' },
    ]);
  });

  it('takes every call of one response whose rows are split by results', () => {
    const split = [first, toolStep(call('d1', 'Bash', { command: 'ls' })), toolResults(result('d1', 'a.txt')), toolStep(call('d2', 'Read', { file_path: 'a.txt' })), toolResults(result('d2', 'text'))];
    expect(stepBatchOf(split, [-1, 0, -1, 0, -1]).map((c) => c.tool)).toEqual(['Bash', 'Read']);
  });

  it('cuts every input field and the start of every result to 300 characters, on one line', () => {
    const long = 'x'.repeat(1000);
    const [use] = stepBatchOf([toolStep(call('c', 'Bash', { command: long })), toolResults(result('c', `first\n${'y'.repeat(1000)}`))], [0, -1]);
    expect(use.fields).toBe(`command: ${'x'.repeat(300)}`);
    expect(use.result).toBe(`first ${'y'.repeat(300 - 6)}`);
  });
});

describe('stepLabelOf: the answer kept as a label', () => {
  it('keeps one line of at most 40 characters and refuses anything else', () => {
    expect(stepLabelOf(` ${ANSWER} `)).toBe(ANSWER);
    expect(stepLabelOf('a'.repeat(STEP_LABEL_MAX_CHARS))).toBe('a'.repeat(STEP_LABEL_MAX_CHARS));
    expect(stepLabelOf('a'.repeat(STEP_LABEL_MAX_CHARS + 1))).toBeUndefined();
    expect(stepLabelOf('Fix\nflaky')).toBeUndefined();
    expect(stepLabelOf('   ')).toBeUndefined();
    expect(stepLabelOf(undefined)).toBeUndefined();
  });
});

describe('stepLabelPrompt', () => {
  it('asks for one line of at most 40 characters and lists one line per call', () => {
    const prompt = stepLabelPrompt(stepBatchOf([first, ...BATCH3], [-1, 0, -1]));
    expect(prompt).toMatch(new RegExp(`at most ${STEP_LABEL_MAX_CHARS} characters`));
    expect(prompt.split('\n').filter((line) => line.startsWith('- '))).toHaveLength(3);
  });
});

describe('the label of a step (OMC_STEP_LABELS=1)', () => {
  it('asks haiku once per step after the first, with the calls of the step before, and places each answer as one row', async () => {
    const messages = [first];
    const fake = fakeDollar({ env: ON, messages, complete: () => ({ isAnswered: true, text: ANSWER }) });
    const handlers = load();
    await turnStep(handlers, fake, at(0));
    messages.push(...BATCH3);
    await turnStep(handlers, fake, at(1));
    messages.push(...BATCH2);
    const before = JSON.stringify(messages);
    later(STEP_LABEL_MIN_GAP_MS);
    await turnStep(handlers, fake, at(2));
    await settled();
    expect(fake.calls.complete).toHaveLength(2);
    expect(fake.calls.complete[0]).toMatchObject({ model: 'haiku' });
    expect(fake.calls.complete[0].prompt.split('\n').filter((line) => line.startsWith('- '))).toHaveLength(3);
    expect(fake.calls.complete[1].prompt.split('\n').filter((line) => line.startsWith('- '))).toHaveLength(2);
    expect(fake.calls.place).toEqual([{ id: 'omc-step-1' }, { id: 'omc-step-2' }]);
    expect(JSON.stringify(await fake.$.session.messages())).toBe(before);
  });

  it('draws the answer of a placed row, and leaves another row to the chain', async () => {
    const messages = [first, ...BATCH3];
    const fake = fakeDollar({ env: ON, messages, complete: () => ({ isAnswered: true, text: ANSWER }) });
    const handlers = load();
    await turnStep(handlers, fake, at(1));
    await settled();
    expect(handlers[MATCHERS]['ui.render']).toEqual({ component: 'Placed' });
    const drawn = await handlers['ui.render'](fake.$, { props: { id: 'omc-step-1', plugin: 'omc' } }, () => 'chain');
    expect(drawn).toEqual({ type: 'Text', children: ANSWER });
    expect(await handlers['ui.render'](fake.$, { props: { id: 'other-row', plugin: 'omc' } }, () => 'chain')).toBe('chain');
  });

  it('a wrong answer draws no row and raises nothing: too long, several lines, or a failed request', async () => {
    const long = 'x'.repeat(STEP_LABEL_MAX_CHARS + 1);
    for (const complete of [
      () => ({ isAnswered: true, text: long }),
      () => ({ isAnswered: true, text: 'Fix\nflaky' }),
      () => ({ isAnswered: false, reason: 'model blocked' }),
      () => { throw new Error('boom'); },
    ]) {
      const fake = fakeDollar({ env: ON, messages: [first, ...BATCH3], complete });
      await expect(turnStep(load(), fake, at(1))).resolves.toEqual({ usage: { input_tokens: 10 } });
      await settled();
      expect(fake.calls.complete).toHaveLength(1);
      expect(fake.calls.place).toEqual([]);
      later(STEP_LABEL_MIN_GAP_MS);
    }
  });

  it('names the calls of one API response whose rows are split by their results: one request with both calls', async () => {
    // One row per block, the result of each between them; the API form joins the two rows of the one response.
    const a1 = toolStep(call('a1', 'Bash', { command: 'npx vitest run parser' }));
    const a2 = toolStep(call('a2', 'Read', { file_path: 'src/parser.ts' }));
    const messages = [first, a1, toolResults(result('a1', 'FAIL parser flaky')), a2, toolResults(result('a2', 'export function parse'))];
    const api = [
      { role: 'user', content: [{ type: 'text', text: first.text }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'a1', name: 'Bash', input: { command: 'npx vitest run parser' } }, { type: 'tool_use', id: 'a2', name: 'Read', input: { file_path: 'src/parser.ts' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a1', content: 'FAIL parser flaky' }, { type: 'tool_result', tool_use_id: 'a2', content: 'export function parse' }] },
    ];
    const fake = fakeDollar({ env: ON, messages, api, complete: () => ({ isAnswered: true, text: ANSWER }) });
    await turnStep(load(), fake, at(1));
    await settled();
    expect(fake.calls.complete).toHaveLength(1);
    expect(fake.calls.complete[0].prompt.split('\n').filter((line) => line.startsWith('- '))).toEqual([
      '- Bash(command: npx vitest run parser) -> FAIL parser flaky',
      '- Read(file_path: src/parser.ts) -> export function parse',
    ]);
  });

  it('asks nothing at the first request of a turn, though the calls of the transcript before it are there', async () => {
    const fake = fakeDollar({ env: ON, messages: [first, ...BATCH3], complete: () => ({ isAnswered: true, text: ANSWER }) });
    await turnStep(load(), fake, at(0));
    await settled();
    expect(fake.calls.complete).toEqual([]);
    expect(fake.calls.place).toEqual([]);
  });

  it('makes no request for a subagent step, and none without the switch', async () => {
    const messages = [first, ...BATCH3];
    const sub = fakeDollar({ env: ON, messages, complete: () => ({ isAnswered: true, text: ANSWER }) });
    const off = fakeDollar({ env: ACTIVE_ENV, messages, complete: () => ({ isAnswered: true, text: ANSWER }) });
    await turnStep(load(), sub, at(1, { agentId: 'a1' }));
    await turnStep(load(), off, at(1));
    await settled();
    expect([sub.calls.complete.length, sub.calls.place.length, off.calls.complete.length, off.calls.place.length]).toEqual([0, 0, 0, 0]);
  });

  it('asks at most once in 3 seconds', async () => {
    const messages = [first, ...BATCH3];
    const fake = fakeDollar({ env: ON, messages, complete: () => ({ isAnswered: true, text: ANSWER }) });
    const handlers = load();
    await turnStep(handlers, fake, at(1));
    later(STEP_LABEL_MIN_GAP_MS - 1);
    await turnStep(handlers, fake, at(2));
    await settled();
    expect(fake.calls.complete).toHaveLength(1);
    later(1);
    await turnStep(handlers, fake, at(3));
    await settled();
    expect(fake.calls.complete).toHaveLength(2);
  });

  it('skips a step while five requests wait for their answers', async () => {
    const messages = [first, ...BATCH3];
    const fake = fakeDollar({ env: ON, messages, complete: () => new Promise((resolve) => { released.push(resolve); }) });
    const handlers = load();
    for (let k = 1; k <= 6; k++) {
      later(STEP_LABEL_MIN_GAP_MS);
      await turnStep(handlers, fake, at(k));
    }
    expect(fake.calls.complete).toHaveLength(5);
  });

  it('stops at 200 labels in a session', async () => {
    const messages = [first, ...BATCH3];
    const fake = fakeDollar({ env: ON, messages, complete: () => ({ isAnswered: true, text: ANSWER }) });
    const handlers = load();
    for (let k = 1; k <= STEP_LABEL_MAX_PER_SESSION + 1; k++) {
      later(STEP_LABEL_MIN_GAP_MS);
      await turnStep(handlers, fake, at(k));
      await settled();
    }
    expect(fake.calls.complete).toHaveLength(STEP_LABEL_MAX_PER_SESSION);
    expect(fake.calls.place).toHaveLength(STEP_LABEL_MAX_PER_SESSION);
  });

  it('sends no secret and no more than 300 characters of a field or of a result', async () => {
    const secret = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123';
    const messages = [
      first,
      toolStep(call('s1', 'Bash', { command: `echo ${secret} ${'x'.repeat(1000)}` })),
      toolResults(result('s1', `${'y'.repeat(1000)}`)),
    ];
    const fake = fakeDollar({ env: ON, messages, complete: () => ({ isAnswered: true, text: ANSWER }) });
    await turnStep(load(), fake, at(1));
    await settled();
    const [{ prompt }] = fake.calls.complete;
    expect(prompt).not.toContain('abcdefghijklmnopqrstuvwxyz0123');
    expect(prompt).not.toMatch(/x{301}/);
    expect(prompt).not.toMatch(/y{301}/);
    expect(prompt).toMatch(/y{300}/);
  });
});
