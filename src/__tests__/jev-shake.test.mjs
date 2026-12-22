import { describe, expect, it } from 'vitest';

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { register } from '../../hooks/jev-compaction.mjs';
import { afterSessionStart } from '../../scripts/lib/jev-compaction-state.mjs';
import { shakeModeOf, shakeSelection } from '../../scripts/lib/jev-shake.mjs';
import { fakeDollar, SPOOL, STATE } from './jev-compaction-tail-harness.mjs';

const ARCHIVE = `${STATE}/compaction-archive/sess-1/`;
const SHAKE_ENV = { OMC_SHAKE: '1', OMC_JEV_COMPACT_TARGET: '0.1', HOME: '/home/u' };
const TASK = 'Task: count the lines of each note.';

/** Every hook the module registered, as { event, matcher, hook }; a matcher is the first argument of `on` when a hook follows it. */
function hooksOf() {
  const hooks = [];
  register((event, a, b) => hooks.push({ event, matcher: b === undefined ? undefined : a, hook: b ?? a }));
  return hooks;
}
const hookOf = (hooks, event, command) => {
  const found = hooks.find((h) => h.event === event && (command === undefined || h.matcher?.command === command));
  if (!found) throw new Error(`no hook for ${event}`);
  return found.hook;
};

/** The task, ten Bash calls with a 10000-character result each, and text rows: 30 messages. The last six are never touched. */
function bashConversation() {
  const m = [{ role: 'user', text: TASK, toolUses: [] }];
  for (let i = 1; i <= 10; i++) {
    m.push({ role: 'assistant', text: `Run ${i}.`, toolUses: [{ tool_use_id: `b${i}`, tool: 'Bash', input: { command: `cat notes-${i}.txt` } }] });
    m.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `b${i}`, text: `OUT-${i} ${'x'.repeat(10000)}`, isError: false }] });
  }
  for (let k = 0; k < 9; k++) m.push({ role: k % 2 === 0 ? 'assistant' : 'user', text: `Text row ${k}.`, toolUses: [] });
  return m;
}

/** The same shape with an image in the first result (a non-text result) and a text result after it. */
function imageConversation() {
  const m = [{ role: 'user', text: TASK, toolUses: [] }];
  m.push({ role: 'assistant', text: 'Look.', toolUses: [{ tool_use_id: 'i1', tool: 'Read', input: { file_path: '/work/shot.png' } }] });
  m.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 'i1', text: '', result: { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }, isError: false }] });
  m.push({ role: 'assistant', text: 'Next.', toolUses: [{ tool_use_id: 'b1', tool: 'Bash', input: { command: 'cat notes.txt' } }] });
  m.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 'b1', text: `OUT-1 ${'y'.repeat(3000)}`, isError: false }] });
  for (let k = 0; k < 6; k++) m.push({ role: k % 2 === 0 ? 'assistant' : 'user', text: `Text row ${k}.`, toolUses: [] });
  return m;
}

const textsOf = (out) => (out.messages ?? []).map((m) => m.text ?? '').join('\n');
const archivedIn = (files) => [...files.keys()].filter((p) => p.startsWith(ARCHIVE) && p.endsWith('.txt'));

describe('/omc-shake: the pure helpers', () => {
  it('reads the mode: elide by default, the words in any case and with spaces around, anything else is no mode', () => {
    expect(shakeModeOf('')).toBe('elide');
    expect(shakeModeOf(undefined)).toBe('elide');
    expect(shakeModeOf(' Images ')).toBe('images');
    expect(shakeModeOf('thinking')).toBe('thinking');
    expect(shakeModeOf('all')).toBeUndefined();
  });

  it('elide takes the oldest text results with a file until the characters reach the target share', () => {
    const cand = (resIdx, archivePath = `/a/${resIdx}.txt`) => ({ resIdx, textOnly: true, archivePath, task: false, fullCost: 1000, traceCost: 100 });
    // Given newest first: the oldest is taken first, and 3000 - 1000 = 2000 > 1500 still goes on, 3000 - 2000 = 1000 <= 1500 stops.
    const chosen = shakeSelection([cand(5), cand(3), cand(1)], 'elide', 3000, 0.5);
    expect(chosen.map((c) => c.resIdx)).toEqual([1, 3]);
  });

  it('elide leaves out a result without a file, a task result, and a result that a trace would not shorten', () => {
    const base = { resIdx: 1, textOnly: true, archivePath: '/a/1.txt', task: false, fullCost: 1000, traceCost: 100 };
    expect(shakeSelection([{ ...base, archivePath: undefined }], 'elide', 1000, 0.1)).toEqual([]);
    expect(shakeSelection([{ ...base, task: true }], 'elide', 1000, 0.1)).toEqual([]);
    expect(shakeSelection([{ ...base, fullCost: 100, traceCost: 100 }], 'elide', 1000, 0.1)).toEqual([]);
  });

  it('images takes every non-text result and nothing else; thinking takes no result', () => {
    const text = { resIdx: 1, textOnly: true, fullCost: 10, traceCost: 5 };
    const image = { resIdx: 3, textOnly: false, fullCost: 10, traceCost: 40 };
    expect(shakeSelection([text, image], 'images', 1000, 0.5)).toEqual([image]);
    expect(shakeSelection([text, image], 'thinking', 1000, 0.5)).toEqual([]);
  });
});

describe('/omc-shake: the command, its plan and the compaction', () => {
  it('registers the command only with OMC_SHAKE=1', async () => {
    const hooks = hooksOf();
    const start = hookOf(hooks, 'session.start');
    const registered = async (env) => {
      const calls = [];
      const fake = fakeDollar({ env, messages: [] });
      await start({ ...fake.$, command: { register: (spec) => calls.push(spec) } }, { cwd: '/work' }, (e) => e);
      return calls.filter((spec) => spec.name === 'omc-shake');
    };
    expect(await registered({ OMC_SHAKE: '1', HOME: '/home/u' })).toEqual([{ name: 'omc-shake', description: 'Shape the next /compact: elide, images or thinking', argumentHint: '[elide|images|thinking]' }]);
    expect(await registered({ HOME: '/home/u' })).toEqual([]);
  });

  it('without OMC_SHAKE a manual compaction goes on as before: no plan is taken and the built-in compaction runs', async () => {
    const hooks = hooksOf();
    const fake = fakeDollar({ env: { HOME: '/home/u' }, messages: bashConversation() });
    let passed = 0;
    const out = await hookOf(hooks, 'session.compact')(fake.$, Object.freeze({ trigger: 'manual', messages: bashConversation() }), async () => { passed++; return { passed: true }; });
    expect(passed).toBe(1);
    expect(out).toEqual({ passed: true });
    expect(fake.calls.fetch).toHaveLength(0);
    expect(archivedIn(fake.files)).toHaveLength(0);
  });

  it('the command sets the plan and answers with the next step, with no compaction and no request', async () => {
    const hooks = hooksOf();
    const fake = fakeDollar({ env: SHAKE_ENV, messages: bashConversation() });
    const out = await hookOf(hooks, 'command.run', 'omc-shake')(fake.$, { command: 'omc-shake', args: 'elide' });
    expect(out.text).toBe('run /compact now');
    expect(fake.calls.compact).toBe(0);
    expect(fake.calls.fetch).toHaveLength(0);
    expect(archivedIn(fake.files)).toHaveLength(0);
    // The plan is module state shared by the tests of this file: the manual compaction takes it here.
    const taken = await hookOf(hooks, 'session.compact')(fake.$, Object.freeze({ trigger: 'manual', messages: bashConversation() }), async () => ({}));
    expect(textsOf(taken).match(/\[compacted\] Bash\(/g)).toHaveLength(10);
  });

  it('a bad argument gives the usage and no plan', async () => {
    const hooks = hooksOf();
    const fake = fakeDollar({ env: SHAKE_ENV, messages: bashConversation() });
    const out = await hookOf(hooks, 'command.run', 'omc-shake')(fake.$, { command: 'omc-shake', args: 'all' });
    expect(out.text.startsWith('usage: /omc-shake')).toBe(true);
    const next = [];
    await hookOf(hooks, 'session.compact')(fake.$, Object.freeze({ trigger: 'manual', messages: bashConversation() }), async (e) => { next.push(e); return { messages: [] }; });
    expect(next).toHaveLength(1);
    expect(archivedIn(fake.files)).toHaveLength(0);
  });

  it('the plan is taken by a manual compaction only, and once', async () => {
    const hooks = hooksOf();
    const compact = hookOf(hooks, 'session.compact');
    const fake = fakeDollar({ env: SHAKE_ENV, messages: bashConversation() });
    await hookOf(hooks, 'command.run', 'omc-shake')(fake.$, { command: 'omc-shake', args: 'elide' });
    const next = [];
    const passThrough = async (e) => { next.push(e); return { messages: [{ role: 'user', text: 'SUMMARY', toolUses: [] }] }; };
    await compact(fake.$, Object.freeze({ trigger: 'auto', messages: bashConversation() }), passThrough);
    await compact(fake.$, Object.freeze({ trigger: 'plugin', messages: bashConversation() }), passThrough);
    expect(next).toHaveLength(2);
    expect(archivedIn(fake.files)).toHaveLength(0);
    const shaken = await compact(fake.$, Object.freeze({ trigger: 'manual', messages: bashConversation() }), passThrough);
    expect(next).toHaveLength(2);
    expect(textsOf(shaken).match(/\[compacted\] Bash\(/g)).toHaveLength(10);
    // The plan is gone: a second manual compaction is the normal one.
    const again = await compact(fake.$, Object.freeze({ trigger: 'manual', messages: bashConversation() }), passThrough);
    expect(next).toHaveLength(3);
    expect(again).toEqual({ messages: [{ role: 'user', text: 'SUMMARY', toolUses: [] }] });
  });

  it('elide traces the ten results with their files, asks nothing and keeps the tail and the user rows word for word', async () => {
    const hooks = hooksOf();
    const messages = bashConversation();
    const fake = fakeDollar({ env: SHAKE_ENV, messages });
    await hookOf(hooks, 'command.run', 'omc-shake')(fake.$, { command: 'omc-shake', args: 'elide' });
    const next = [];
    const out = await hookOf(hooks, 'session.compact')(fake.$, Object.freeze({ trigger: 'manual', messages }), async (e) => { next.push(e); return {}; });
    expect(next).toHaveLength(0);
    expect(textsOf(out).match(/\[compacted\] Bash\(/g)).toHaveLength(10);
    expect(textsOf(out)).toContain(`${ARCHIVE}b1.txt`);
    expect(archivedIn(fake.files)).toHaveLength(10);
    expect(fake.files.get(`${ARCHIVE}b3.txt`)).toContain(`OUT-3 ${'x'.repeat(10000)}`);
    expect(fake.calls.fetch).toHaveLength(0);
    expect(fake.calls.model).toHaveLength(0);
    expect(fake.calls.fork).toHaveLength(0);
    expect(fake.calls.compact).toBe(0);
    expect(out.messages.slice(-6).map((m) => m.text)).toEqual(messages.slice(-6).map((m) => m.text));
    expect(out.messages.some((m) => m.role === 'user' && m.text === TASK)).toBe(true);
  });

  it('images removes only the non-text results of the older rows, and writes no file', async () => {
    const hooks = hooksOf();
    const messages = imageConversation();
    const fake = fakeDollar({ env: SHAKE_ENV, messages });
    await hookOf(hooks, 'command.run', 'omc-shake')(fake.$, { command: 'omc-shake', args: 'images' });
    const out = await hookOf(hooks, 'session.compact')(fake.$, Object.freeze({ trigger: 'manual', messages }), async () => ({}));
    expect(textsOf(out)).toContain('[compacted] Read(');
    expect(textsOf(out)).toContain('non-text result (image or file) removed');
    expect(textsOf(out)).not.toContain('[compacted] Bash(');
    expect(out.messages.some((m) => (m.toolResults || []).some((r) => r.text === `OUT-1 ${'y'.repeat(3000)}`))).toBe(true);
    expect(archivedIn(fake.files)).toHaveLength(0);
  });

  it('thinking removes no result: the results stay and no file is written', async () => {
    const hooks = hooksOf();
    const messages = bashConversation();
    const fake = fakeDollar({ env: SHAKE_ENV, messages });
    await hookOf(hooks, 'command.run', 'omc-shake')(fake.$, { command: 'omc-shake', args: 'thinking' });
    const out = await hookOf(hooks, 'session.compact')(fake.$, Object.freeze({ trigger: 'manual', messages }), async () => ({}));
    expect(textsOf(out)).not.toContain('[compacted]');
    expect(out.messages.filter((m) => (m.toolResults || []).length)).toHaveLength(10);
    expect(archivedIn(fake.files)).toHaveLength(0);
    expect(fake.calls.fetch).toHaveLength(0);
  });

  it('the command is ours only with OMC_SHAKE=1 and its own name: anything else goes to the next hook', async () => {
    const hooks = hooksOf();
    const command = hookOf(hooks, 'command.run', 'omc-shake');
    const off = fakeDollar({ env: { HOME: '/home/u' }, messages: bashConversation() });
    const on = fakeDollar({ env: SHAKE_ENV, messages: bashConversation() });
    const seen = [];
    const next = async (e) => { seen.push(e); return { text: 'next' }; };
    expect(await command(off.$, { command: 'omc-shake', args: 'elide' }, next)).toEqual({ text: 'next' });
    expect(await command(on.$, { command: 'cut', args: 'list' }, next)).toEqual({ text: 'next' });
    expect(seen.map((e) => e.command)).toEqual(['omc-shake', 'cut']);
    // Nothing was planned: the manual compaction is the host's, and no file is written.
    const passed = [];
    await hookOf(hooks, 'session.compact')(on.$, Object.freeze({ trigger: 'manual', messages: bashConversation() }), async (e) => { passed.push(e); return {}; });
    expect(passed).toHaveLength(1);
    expect(archivedIn(on.files)).toHaveLength(0);
  });

  it('a plan made in another session is dropped, not taken', async () => {
    const hooks = hooksOf();
    const fake = fakeDollar({ env: SHAKE_ENV, messages: bashConversation() });
    await hookOf(hooks, 'command.run', 'omc-shake')(fake.$, { command: 'omc-shake', args: 'elide' }, async () => ({}));
    const elsewhere = { ...fake.$, session: { ...fake.$.session, id: async () => 'sess-2' } };
    const next = [];
    await hookOf(hooks, 'session.compact')(elsewhere, Object.freeze({ trigger: 'manual', messages: bashConversation() }), async (e) => { next.push(e); return {}; });
    expect(next).toHaveLength(1);
    expect(archivedIn(fake.files)).toHaveLength(0);
    // The plan is gone: the next manual compaction of the first session is the host's too.
    await hookOf(hooks, 'session.compact')(fake.$, Object.freeze({ trigger: 'manual', messages: bashConversation() }), async (e) => { next.push(e); return {}; });
    expect(next).toHaveLength(2);
    expect(archivedIn(fake.files)).toHaveLength(0);
  });

  it('a conversation the plan cannot serve goes to the module compaction when the point is on, not to the host summary', async () => {
    const hooks = hooksOf();
    const short = [{ role: 'user', text: TASK, toolUses: [] }, { role: 'assistant', text: 'Hi.', toolUses: [] }, { role: 'user', text: 'Thanks.', toolUses: [] }];
    const fake = fakeDollar({ env: { ...SHAKE_ENV, OMC_JEV: 'compaction:active', TYPESAFE_API_KEY: 'test-key' }, messages: short });
    await hookOf(hooks, 'command.run', 'omc-shake')(fake.$, { command: 'omc-shake', args: 'elide' }, async () => ({}));
    await hookOf(hooks, 'session.compact')(fake.$, Object.freeze({ trigger: 'manual', messages: short }), async () => ({ messages: [] }));
    const events = [...fake.files.entries()].filter(([p]) => p.startsWith(SPOOL)).map(([, text]) => JSON.parse(text));
    expect(events.some((r) => r.event === 'compact' && r.trigger === 'manual')).toBe(true);
    expect(events.some((r) => r.event === 'shake')).toBe(false);
  });

  it('writes a shake record to the spool only while the compaction point is on', async () => {
    const hooks = hooksOf();
    const spoolEvents = (fake) => [...fake.files.entries()].filter(([p]) => p.startsWith(SPOOL)).map(([, text]) => JSON.parse(text).event);
    for (const [env, want] of [[SHAKE_ENV, []], [{ ...SHAKE_ENV, OMC_JEV: 'compaction:active', TYPESAFE_API_KEY: 'test-key' }, ['shake']]]) {
      const messages = bashConversation();
      const fake = fakeDollar({ env, messages });
      await hookOf(hooks, 'command.run', 'omc-shake')(fake.$, { command: 'omc-shake', args: 'elide' }, async () => ({}));
      await hookOf(hooks, 'session.compact')(fake.$, Object.freeze({ trigger: 'manual', messages }), async () => ({}));
      expect(spoolEvents(fake)).toEqual(want);
    }
  });
});

describe('/omc-shake: the SessionStart after it', () => {
  it('claims its shake record like a /cut: no module_missing, no message, no registry', () => {
    const dir = mkdtempSync(join(tmpdir(), 'jev-shake-start-'));
    const env = { OMC_JEV: 'compaction:active', TYPESAFE_API_KEY: 'test-key', OMC_JEV_LOG_DIR: join(dir, 'jev') };
    const spool = join(dir, 'jev', 'compaction-spool');
    mkdirSync(spool, { recursive: true });
    const sid = 'sess-shake';
    writeFileSync(join(spool, `${sid}--${Date.now()}-abc123.json`), JSON.stringify({ ts: new Date().toISOString(), point: 'compaction', event: 'shake', session_id: sid, agent_id: null, trigger: 'manual', mode: 'elide', result: 'shaken', traced: 3 }));
    expect(afterSessionStart({ session_id: sid, source: 'compact' }, {}, env)).toEqual({});
    const rows = readFileSync(join(dir, 'jev', 'compaction.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(rows.map((r) => r.event)).toEqual(['shake']);
    expect(readdirSync(spool)).toEqual([]);
  });
});
