/**
 * Tests for the checkpoint and rewind tools (OMC_CHECKPOINT=1, scripts/lib/checkpoint-rewind.mjs) and their wiring in
 * hooks/jev-compaction.mjs, scripts/persistent-mode.mjs and scripts/skill-injector.mjs.
 *
 * The host is a fake `$`: an in-memory store and files, a session with rows, and a `next` that stands for the host's own answer.
 * The module is driven the way the host drives it: register(on) collects the handlers.
 */

import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { register } from '../../hooks/jev-compaction.mjs';
import {
  CHECKPOINT_TOOL,
  REWIND_TOOL,
  checkpointCall,
  checkpointFilePath,
  checkpointReminder,
  checkpointStopReason,
  collapseRewind,
  rewindCall,
  rewindCompact,
  rewindDue,
} from '../../scripts/lib/checkpoint-rewind.mjs';

const tmp = mkdtempSync(join(tmpdir(), 'checkpoint-rewind-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const SESSION = 'sess-1';
const CWD = '/work/project';

/** The host row shapes the module reads: an assistant row carries its calls, a user row carries their results. */
const call = (id, tool, input = {}) => ({ role: 'assistant', text: '', toolUses: [{ tool_use_id: id, tool, input }], toolResults: [] });
const result = (id, text, isError = false) => ({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: id, text, isError }] });
const say = (role, text) => ({ role, text, toolUses: [], toolResults: [] });
const read = (id) => call(id, 'Read', { file_path: `/work/project/${id}.md` });

/** The fake host: `env` answers $.env.get, `rows` is the conversation (compacting replaces it, as the host does). */
function fakeHost({ env = { OMC_CHECKPOINT: '1' }, rows = [] } = {}) {
  const host = { rows, files: new Map(), store: new Map(), registered: [], compactCalls: [] };
  host.$ = {
    env: { get: async (name) => env[name] },
    session: {
      id: async () => SESSION,
      cwd: async () => CWD,
      messages: async () => host.rows,
      compact: async () => undefined,
    },
    store: {
      get: async (key) => host.store.get(key),
      set: async (key, value) => { host.store.set(key, value); },
      delete: async (key) => { host.store.delete(key); },
    },
    fs: {
      read: async (path) => host.files.get(path),
      write: async (path, text) => { host.files.set(path, text); },
      remove: async (path) => { host.files.delete(path); },
    },
    tool: { register: async (spec) => { host.registered.push(spec); } },
  };
  return host;
}

const passed = (e) => ({ passedThrough: e });
const next = (e) => passed(e);
const textOf = (out) => out.content[0].text;

/** The handlers register(on) hands the host, keyed by event (tool.call by its matcher's tool name). */
function handlersOf() {
  const events = new Map();
  const tools = new Map();
  register((event, matcher, handler) => {
    if (event === 'tool.call') tools.set(matcher.tool, handler);
    else events.set(event, matcher);
  });
  return { events, tools };
}

/** The module's own compaction as the host runs it: session.compact asks the handler with trigger `plugin`, and its answer replaces the rows. */
function wireCompaction(host, handlers) {
  host.$.session.compact = async () => {
    host.compactCalls.push(true);
    const out = await handlers.events.get('session.compact')(host.$, { trigger: 'plugin', messages: host.rows }, next);
    if (Array.isArray(out?.messages)) host.rows = out.messages;
    return out;
  };
}

/** The 14-row history of the design: the checkpoint at 4/5, exploration 6-10, the rewind at 11/12, the closing text at 13. */
function fourteenRows() {
  return [
    say('user', 'task'),
    say('assistant', 'plan'),
    say('user', 'more'),
    say('assistant', 'notes'),
    call('c1', CHECKPOINT_TOOL, { goal: 'g' }),
    result('c1', 'Checkpoint: g\nFinish exploration and formulate findings.'),
    read('r1'), result('r1', 'one'),
    read('r2'), result('r2', 'two'),
    read('r3'), result('r3', 'three'),
    call('w1', REWIND_TOOL, { report: 'R' }),
    result('w1', 'Rewind accepted. The exploration since the checkpoint will be collapsed into this report when the turn ends.'),
    say('assistant', 'done'),
  ];
}

describe('checkpoint and rewind tools', () => {
  it('without OMC_CHECKPOINT=1 nothing is registered and the calls pass on', async () => {
    const host = fakeHost({ env: {} });
    const { registerCheckpointTools } = await import('../../scripts/lib/checkpoint-rewind.mjs');
    expect(await registerCheckpointTools(host.$)).toBe(false);
    expect(host.registered).toHaveLength(0);
    expect(await checkpointCall(host.$, { goal: 'g' }, next)).toEqual(passed({ goal: 'g' }));
    expect(await rewindCall(host.$, { report: 'R' }, next)).toEqual(passed({ report: 'R' }));
  });

  it('the switch registers the checkpoint and rewind tools', async () => {
    const host = fakeHost();
    const handlers = handlersOf();
    await handlers.events.get('session.start')(host.$, { cwd: CWD }, next);
    expect(host.registered.map((spec) => spec.name)).toEqual([CHECKPOINT_TOOL, REWIND_TOOL]);
    expect(handlers.tools.has(CHECKPOINT_TOOL)).toBe(true);
    expect(handlers.tools.has(REWIND_TOOL)).toBe(true);
  });

  it('checkpoint answers with its goal and refuses a second active one', async () => {
    const host = fakeHost();
    const first = await checkpointCall(host.$, { goal: 'g' }, next);
    expect(first.isError).toBeUndefined();
    expect(textOf(first).startsWith('Checkpoint: g\n')).toBe(true);
    expect(textOf(first)).toContain('Finish exploration and formulate findings.');
    const second = await checkpointCall(host.$, { goal: 'h' }, next);
    expect(second.isError).toBe(true);
    expect(textOf(second)).toBe('Checkpoint already active.');
  });

  it('rewind needs an active checkpoint and is accepted once', async () => {
    const host = fakeHost();
    const early = await rewindCall(host.$, { report: 'R' }, next);
    expect(early.isError).toBe(true);
    await checkpointCall(host.$, { goal: 'g' }, next);
    const accepted = await rewindCall(host.$, { report: 'R' }, next);
    expect(accepted.isError).toBeUndefined();
    expect(textOf(accepted)).toBe('Rewind accepted. The exploration since the checkpoint will be collapsed into this report when the turn ends.');
    const again = await rewindCall(host.$, { report: 'S' }, next);
    expect(again.isError).toBe(true);
  });

  it('the collapse keeps the checkpoint pair, drops the exploration up to the rewind result, and clears the state', async () => {
    const host = fakeHost({ rows: fourteenRows() });
    await checkpointCall(host.$, { goal: 'g' }, next);
    await rewindCall(host.$, { report: 'R' }, next);
    const out = await rewindCompact(host.$, { trigger: 'plugin', messages: fourteenRows() });
    expect(out.messages).toHaveLength(7);
    expect(out.messages.slice(0, 5)).toEqual(fourteenRows().slice(0, 5));
    expect(out.messages[5].toolResults[0].text).toBe('Checkpoint: g\nFinish exploration and formulate findings.\n\nCheckpoint report (g): R');
    expect(out.messages[6]).toEqual(say('assistant', 'done'));
    expect(out.messages.some((m) => m.toolUses.some((u) => u.tool === REWIND_TOOL))).toBe(false);
    expect(host.store.size).toBe(0);
    expect(await rewindDue(host.$)).toBe(false);
  });

  it('without the checkpoint result the report goes to the rewind result with the anchor lost note', () => {
    const rows = [say('user', 'task'), call('w1', REWIND_TOOL, { report: 'R' }), result('w1', 'Rewind accepted.'), say('assistant', 'done')];
    const out = collapseRewind(rows, { goal: 'g', report: 'R' });
    expect(out).toHaveLength(4);
    expect(out[1]).toEqual(rows[1]);
    expect(out[2].toolResults[0].text).toContain('Checkpoint report (g): R');
    expect(out[2].toolResults[0].text).toContain('anchor lost');
  });

  it('only a plugin compaction collapses; an automatic one leaves the state as it is', async () => {
    const host = fakeHost({ rows: fourteenRows() });
    const handlers = handlersOf();
    await handlers.events.get('session.start')(host.$, { cwd: CWD }, next);
    await checkpointCall(host.$, { goal: 'g' }, next);
    await rewindCall(host.$, { report: 'R' }, next);
    const out = await handlers.events.get('session.compact')(host.$, { trigger: 'auto', messages: host.rows }, next);
    expect(out).toEqual(passed({ trigger: 'auto', messages: host.rows }));
    expect(await rewindDue(host.$)).toBe(true);
  });

  it('turn.complete with an accepted rewind asks the host for the compaction that collapses it', async () => {
    const host = fakeHost({ rows: fourteenRows() });
    const handlers = handlersOf();
    wireCompaction(host, handlers);
    await handlers.events.get('session.start')(host.$, { cwd: CWD }, next);
    await handlers.tools.get(CHECKPOINT_TOOL)(host.$, { tool: CHECKPOINT_TOOL, goal: 'g' }, next);
    await handlers.tools.get(REWIND_TOOL)(host.$, { tool: REWIND_TOOL, report: 'R' }, next);
    await handlers.events.get('turn.complete')(host.$, { agentId: undefined }, async () => undefined);
    expect(host.compactCalls).toHaveLength(1);
    expect(host.rows).toHaveLength(7);
    expect(host.store.size).toBe(0);
  });

  it('session.start restores an open checkpoint and not a closed one', async () => {
    const open = fakeHost({ rows: fourteenRows().slice(0, 6) });
    const handlers = handlersOf();
    await handlers.events.get('session.start')(open.$, { cwd: CWD }, next);
    expect(await checkpointCall(open.$, { goal: 'x' }, next)).toMatchObject({ isError: true, content: [{ text: 'Checkpoint already active.' }] });

    const closed = fakeHost({ rows: fourteenRows() });
    await handlers.events.get('session.start')(closed.$, { cwd: CWD }, next);
    expect(closed.store.size).toBe(0);
    expect(await checkpointCall(closed.$, { goal: 'x' }, next)).not.toMatchObject({ isError: true });
  });

  it('an open checkpoint holds the stop up to three times and a rewind releases it', () => {
    const path = checkpointFilePath(tmp, 'stop-session');
    writeFileSync(path, JSON.stringify({ goal: 'g', startedAt: 'now' }));
    for (let i = 0; i < 3; i++) expect(checkpointStopReason(path)).toContain('You MUST call rewind');
    expect(checkpointStopReason(path)).toBeUndefined();
    expect(JSON.parse(readFileSync(path, 'utf8')).blocks).toBe(3);

    const rewound = checkpointFilePath(tmp, 'stop-rewound');
    writeFileSync(rewound, JSON.stringify({ goal: 'g', pendingRewind: 'R' }));
    expect(checkpointStopReason(rewound)).toBeUndefined();
    expect(checkpointStopReason(join(tmp, 'missing.json'))).toBeUndefined();
  });

  it('the reminder is given only while a checkpoint is open', () => {
    const path = checkpointFilePath(tmp, 'reminder-session');
    expect(checkpointReminder(path)).toBe('');
    writeFileSync(path, JSON.stringify({ goal: 'g' }));
    expect(checkpointReminder(path)).toContain('checkpoint');
    writeFileSync(path, JSON.stringify({ goal: 'g', pendingRewind: 'R' }));
    expect(checkpointReminder(path)).toBe('');
  });
});

