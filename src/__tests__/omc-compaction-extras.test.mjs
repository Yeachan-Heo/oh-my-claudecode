/* global Buffer, process, setTimeout, URL */
/**
 * Facts saved before a compaction (OMC_MEMORY_FLUSH). The hooks module asks a fork of the session for at most 8 facts once per
 * compaction cycle, near the lower of the host's threshold and the own one, and writes the answer; SessionStart after the compaction
 * adds it as one block and removes the file once the context carries it. Off unless the switch is set to active or shadow, and nothing
 * is requested without the compaction point.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { memoryFlushForTests, promptSectionForTests, register } from '../../hooks/jev-compaction.mjs';
import { compactMemorySection, memoryFlushBlock, memoryFlushDue, memoryFlushFileName, memoryFlushModeOf, memoryFlushPrompt, memoryFlushText, MEMORY_FLUSH_HEADER, PROMPT_SECTION_PINS, promptSectionModeOf } from '../../scripts/lib/omc-compaction-extras.mjs';
import { readMemoryFlushRestore } from '../../scripts/lib/memory-flush-restore.mjs';
import { ACTIVE_ENV, STATE, fakeDollar, hostUsage, withRows } from './jev-compaction-tail-harness.mjs';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const SESSION_START = join(__dirname, '..', '..', 'scripts', 'session-start.mjs');
const FILE = `${STATE}/memory-flush/sess-1.md`;
const ON = { ...ACTIVE_ENV, OMC_MEMORY_FLUSH: 'active' };
const SESSION = 'sess-1';

// The host's usage: `tokens` in the context and a compaction threshold of 100 000 tokens (the window the host compacts at).
const usageAt = (tokens) => (opts) => ({ context: { tokens, window: 200000, ...(opts?.breakdown ? { breakdown: { rawMaxTokens: 100000, autoCompactThreshold: 100000 } } : {}) } });

function hooksWith() {
  const handlers = {};
  register((event, hook) => { handlers[event] = hook; });
  return handlers;
}
const turn = (handlers, fake) => handlers['turn.complete'](fake.$, { isAborted: false }, async () => 'ok');
const flushRecords = (fake) => fake.records().filter((r) => r.event === 'memory_flush');

describe('memoryFlushModeOf', () => {
  it('reads active and shadow in any case and with surrounding spaces; anything else is off', () => {
    expect([' Active ', 'shadow', 'ACTIVE', '1', 'on', '', undefined].map(memoryFlushModeOf)).toEqual(['active', 'shadow', 'active', 'off', 'off', 'off', 'off']);
  });
});

describe('memoryFlushDue', () => {
  it('is true from the threshold less 4 000 tokens on', () => {
    expect([memoryFlushDue(96000, 100000), memoryFlushDue(95999, 100000), memoryFlushDue(96500, 100000)]).toEqual([true, false, true]);
  });

  it('is false for a missing count or threshold', () => {
    expect([memoryFlushDue(undefined, 100000), memoryFlushDue(96500, undefined), memoryFlushDue(NaN, 100000)]).toEqual([false, false, false]);
  });
});

describe('memoryFlushFileName and memoryFlushPrompt', () => {
  it('replaces every character outside A-Za-z0-9_- so the id stays in its directory', () => {
    expect(memoryFlushFileName('../a b/c.d')).toBe('___a_b_c_d.md');
  });

  it('asks for at most 8 points', () => {
    expect(memoryFlushPrompt()).toMatch(/At most 8 points/);
  });
});

describe('memoryFlushText and memoryFlushBlock', () => {
  it('keeps the text within 1 200 bytes with the header, and never cuts a character in two', () => {
    const room = 1200 - Buffer.byteLength(`${MEMORY_FLUSH_HEADER}\n`, 'utf8');
    expect(memoryFlushText('x'.repeat(2000))).toBe('x'.repeat(room));
    expect(memoryFlushText('\u{1F600}'.repeat(1300))).toBe('\u{1F600}'.repeat(Math.floor(room / 4)));
  });

  it('keeps every character of the saved text in the block, whatever its byte length', () => {
    const saved = memoryFlushText('\u0105'.repeat(2000));
    expect(memoryFlushBlock('\u0105'.repeat(2000))).toBe(`${MEMORY_FLUSH_HEADER}\n${saved}`);
  });

  it('builds one block with the header of at most 1 200 bytes, cut in whole characters', () => {
    const block = memoryFlushBlock('\u00e9'.repeat(1200));
    expect(block.startsWith(`${MEMORY_FLUSH_HEADER}\n`)).toBe(true);
    expect(Buffer.byteLength(block, 'utf8')).toBeLessThanOrEqual(1200);
    expect(block).not.toContain('\ufffd');
  });

  it('returns null for an empty text', () => {
    expect([memoryFlushBlock(''), memoryFlushBlock('  \n ')]).toEqual([null, null]);
  });
});

describe('readMemoryFlushRestore', () => {
  let home;
  let file;

  beforeEach(() => {
    home = mkdtempSync(join(homedir(), 'omc-memory-flush-'));
    mkdirSync(join(home, '.omc', 'state', 'jev', 'memory-flush'), { recursive: true });
    file = join(home, '.omc', 'state', 'jev', 'memory-flush', `${SESSION}.md`);
    writeFileSync(file, '- decision: use the fork\n');
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('reads the block of the session from the jev state directory when the switch is active', () => {
    expect(readMemoryFlushRestore({ OMC_MEMORY_FLUSH: 'active' }, home, SESSION)?.full).toBe(`${MEMORY_FLUSH_HEADER}\n- decision: use the fork`);
  });

  it('reads from OMC_JEV_LOG_DIR when it is set', () => {
    const logDir = mkdtempSync(join(homedir(), 'omc-memory-flush-log-'));
    mkdirSync(join(logDir, 'memory-flush'));
    writeFileSync(join(logDir, 'memory-flush', `${SESSION}.md`), '- open question: the name');
    try {
      expect(readMemoryFlushRestore({ OMC_MEMORY_FLUSH: 'active', OMC_JEV_LOG_DIR: logDir }, home, SESSION)?.full).toBe(`${MEMORY_FLUSH_HEADER}\n- open question: the name`);
    } finally {
      rmSync(logDir, { recursive: true, force: true });
    }
  });

  it('leaves the file in place until its block is confirmed, and removes it on commit', () => {
    const claim = readMemoryFlushRestore({ OMC_MEMORY_FLUSH: 'active' }, home, SESSION);
    expect([existsSync(file), claim.short]).toEqual([true, null]);
    claim.commit();
    expect([existsSync(file), readMemoryFlushRestore({ OMC_MEMORY_FLUSH: 'active' }, home, SESSION)]).toEqual([false, null]);
  });

  it('returns null with the switch off or in shadow, without a file, or without a session id', () => {
    expect([
      readMemoryFlushRestore({}, home, SESSION),
      readMemoryFlushRestore({ OMC_MEMORY_FLUSH: 'shadow' }, home, SESSION),
      readMemoryFlushRestore({ OMC_MEMORY_FLUSH: 'active' }, home, 'other'),
      readMemoryFlushRestore({ OMC_MEMORY_FLUSH: 'active' }, home, ''),
    ]).toEqual([null, null, null, null]);
  });
});

describe('SessionStart after a compaction with OMC_MEMORY_FLUSH=active', () => {
  let root;
  let project;
  let home;
  const factFile = () => join(home, '.omc', 'state', 'jev', 'memory-flush', `${SESSION}.md`);

  // The hook's additionalContext, run with a fresh HOME and the environment in `cwd`; '' when there is none.
  function startContext(source, env = {}, cwd = project) {
    const base = { ...process.env, HOME: home, USERPROFILE: home };
    for (const key of ['OMC_MEMORY_FLUSH', 'OMC_JEV_LOG_DIR', 'OMC_STATE_DIR', 'CLAUDE_PLUGIN_ROOT', 'OMC_JEV', 'OMC_SESSION_START_CONTEXT_BUDGET']) delete base[key];
    const stdout = execFileSync(process.execPath, [SESSION_START], {
      input: JSON.stringify({ session_id: SESSION, source, cwd }),
      encoding: 'utf-8',
      env: { ...base, ...env },
      timeout: 15000,
    });
    if (stdout.trim() === '') return '';
    return JSON.parse(stdout)?.hookSpecificOutput?.additionalContext ?? '';
  }

  // The saved-facts block of the hook's output, or '' when there is none.
  function sessionStart(source, env = {}, cwd = project) {
    const context = startContext(source, env, cwd);
    const start = context.indexOf(MEMORY_FLUSH_HEADER);
    if (start < 0) return '';
    const end = context.indexOf('</session-restore>', start);
    return context.slice(start, end < 0 ? undefined : end).trim();
  }

  // A PreCompact checkpoint of SESSION in `dir`: the restore that SessionStart after a compaction gives (scripts/lib/precompact-restore.mjs).
  function writeCheckpoint(dir) {
    const checkpoints = join(dir, '.omc', 'state', 'checkpoints');
    mkdirSync(checkpoints, { recursive: true });
    const createdAt = new Date().toISOString();
    writeFileSync(join(checkpoints, `checkpoint-${createdAt.replace(/[:.]/g, '-')}.json`), JSON.stringify({
      created_at: createdAt, session_id: SESSION, trigger: 'auto', active_modes: {}, todo_summary: { pending: 2, in_progress: 1, completed: 4 }, wisdom_exported: false,
    }));
  }

  beforeEach(() => {
    root = mkdtempSync(join(homedir(), 'omc-memory-flush-start-'));
    project = join(root, 'project');
    home = join(root, 'home');
    mkdirSync(project, { recursive: true });
    mkdirSync(home, { recursive: true });
    execFileSync('git', ['init', '--quiet'], { cwd: project, stdio: 'ignore' });
    mkdirSync(join(home, '.omc', 'state', 'jev', 'memory-flush'), { recursive: true });
    writeFileSync(factFile(), '- decision: keep the module');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('adds the saved facts as one block after a compaction, and removes the file once they are in the context', () => {
    expect(sessionStart('compact', { OMC_MEMORY_FLUSH: 'active' })).toBe(`${MEMORY_FLUSH_HEADER}\n- decision: keep the module`);
    expect(existsSync(factFile())).toBe(false);
  });

  it('adds the saved facts in a session outside a repository too, and removes the file', () => {
    expect(sessionStart('compact', { OMC_MEMORY_FLUSH: 'active' }, home)).toBe(`${MEMORY_FLUSH_HEADER}\n- decision: keep the module`);
    expect(existsSync(factFile())).toBe(false);
  });

  it('keeps the file when the context budget has no room for the block', () => {
    expect([sessionStart('compact', { OMC_MEMORY_FLUSH: 'active', OMC_SESSION_START_CONTEXT_BUDGET: '20' }), existsSync(factFile())]).toEqual(['', true]);
  });

  it('keeps the file when a notepad fills the budget and cuts the saved facts', () => {
    const facts = `- decision: ${'k'.repeat(1000)}`;
    writeFileSync(factFile(), facts);
    mkdirSync(join(project, '.omc'), { recursive: true });
    writeFileSync(join(project, '.omc', 'notepad.md'), `## Priority Context\n${'P'.repeat(5000)}\n`);
    const context = startContext('compact', { OMC_MEMORY_FLUSH: 'active', OMC_SESSION_START_CONTEXT_BUDGET: '6000' });
    expect([context.includes('[NOTEPAD - Priority Context]'), context.includes(facts), existsSync(factFile())]).toEqual([true, false, true]);
  });

  it('keeps the checkpoint restore whole when the facts and a notepad are over the budget, and the facts make way', () => {
    const facts = `- decision: ${'k'.repeat(1000)}`;
    writeFileSync(factFile(), facts);
    writeCheckpoint(project);
    const restoreOnly = startContext('compact', { OMC_MEMORY_FLUSH: 'off' });
    const restoreEnd = '</session-restore>\n\n---\n';
    expect(restoreOnly).toContain('[PRECOMPACT CHECKPOINT RESTORED]');
    const restoreBlock = restoreOnly.slice(0, restoreOnly.indexOf(restoreEnd) + restoreEnd.length);
    // The replay marker of the restore is cleared, so the second run restores the same checkpoint and its text is the same.
    rmSync(join(project, '.omc', 'state', 'checkpoints-restored'), { recursive: true, force: true });
    writeFileSync(join(project, '.omc', 'notepad.md'), `## Priority Context\n${'P'.repeat(500)}\n`);
    // The budget fits the restore and the facts together, but not with the notepad as well.
    const factsBlock = `<session-restore kind="facts">\n\n${MEMORY_FLUSH_HEADER}\n${facts}\n\n</session-restore>\n\n---\n`;
    const budget = String(restoreOnly.length + factsBlock.length + 50);
    const context = startContext('compact', { OMC_MEMORY_FLUSH: 'active', OMC_SESSION_START_CONTEXT_BUDGET: budget });
    expect([context.includes(restoreBlock), context.includes(facts), existsSync(factFile())]).toEqual([true, false, true]);
  });

  it('adds nothing after a startup, or with the switch off', () => {
    expect([sessionStart('startup', { OMC_MEMORY_FLUSH: 'active' }), sessionStart('compact')]).toEqual(['', '']);
    expect(existsSync(factFile())).toBe(true);
  });
});

describe('the own threshold saves the facts before a compaction (OMC_MEMORY_FLUSH)', () => {
  it('an off-record session asks no model and writes no file or record, with both switches on', async () => {
    const fake = fakeDollar({ env: { ...ON, OMC_OFF_RECORD: '1' }, messages: withRows([]), usage: usageAt(96500), fork: () => ({ isAnswered: true, text: '- decision: keep the module' }) });
    fake.files.set(`${STATE}/off-record/${SESSION}`, '');
    await turn(hooksWith(), fake);
    await memoryFlushForTests.settled();
    expect(fake.calls.fork).toHaveLength(0);
    expect(fake.files.has(FILE)).toBe(false);
    expect([...fake.files.values()].some((text) => String(text).includes('memory_flush'))).toBe(false);
  });

  it('asks the fork once at the threshold less 4 000 tokens and writes at most 1 200 characters', async () => {
    const messages = withRows([]);
    const before = JSON.stringify(messages);
    const fake = fakeDollar({ env: ON, messages, usage: usageAt(96500), fork: () => ({ isAnswered: true, text: '- decision: keep the module\n'.repeat(100) }) });
    const handlers = hooksWith();
    await turn(handlers, fake);
    await memoryFlushForTests.settled();
    expect(fake.calls.fork).toHaveLength(1);
    expect(fake.calls.fork[0].prompt).toMatch(/At most 8 points/);
    expect([...fake.files.get(FILE)].length).toBeLessThanOrEqual(1200);
    expect(JSON.stringify(await fake.$.session.messages())).toBe(before);
    expect(flushRecords(fake)).toMatchObject([{ result: 'saved', session_id: SESSION }]);
  });

  it('saves neither a key nor a line that names a private path from the fork answer', async () => {
    const answer = '- decision: keep the module\n- key: sk-abcdefghijklmnop1234\n- the keys sit in /home/u/vault-keys/notes.txt\n';
    const fake = fakeDollar({ env: { ...ON, OMC_JEV_COMPACT_PRIVATE_PATHS: '/home/u/vault-keys' }, messages: withRows([]), usage: usageAt(96500), fork: () => ({ isAnswered: true, text: answer }) });
    await turn(hooksWith(), fake);
    await memoryFlushForTests.settled();
    const saved = fake.files.get(FILE);
    expect(saved).toContain('- decision: keep the module');
    expect(saved).not.toMatch(/abcdefghijklmnop1234|vault-keys/);
    expect(flushRecords(fake)).toMatchObject([{ result: 'saved' }]);
    expect(JSON.stringify(flushRecords(fake))).not.toMatch(/abcdefghijklmnop1234|vault-keys/);
  });

  it('asks no second time in the same cycle', async () => {
    const fake = fakeDollar({ env: ON, messages: withRows([]), usage: usageAt(96500) });
    const handlers = hooksWith();
    await turn(handlers, fake);
    await memoryFlushForTests.settled();
    await turn(handlers, fake);
    await memoryFlushForTests.settled();
    expect(fake.calls.fork).toHaveLength(1);
  });

  it('asks again after a compaction of the main loop once the threshold is reached again', async () => {
    const messages = withRows([]);
    const fake = fakeDollar({ env: { ...ACTIVE_ENV, OMC_JEV: 'compaction', OMC_MEMORY_FLUSH: 'active' }, messages, usage: usageAt(96500) });
    const handlers = hooksWith();
    await turn(handlers, fake);
    await memoryFlushForTests.settled();
    await handlers['session.compact'](fake.$, Object.freeze({ trigger: 'manual', messages }), async () => ({ messages: [{ role: 'user', text: 'SUMMARY', toolUses: [] }] }));
    await turn(handlers, fake);
    await memoryFlushForTests.settled();
    expect(fake.calls.fork).toHaveLength(2);
  });

  it('writes no facts when the fork does not answer, and does not ask again in that cycle', async () => {
    const fake = fakeDollar({ env: ON, messages: withRows([]), usage: usageAt(96500), fork: () => ({ isAnswered: false, reason: 'model blocked' }) });
    const handlers = hooksWith();
    await turn(handlers, fake);
    await memoryFlushForTests.settled();
    await turn(handlers, fake);
    await memoryFlushForTests.settled();
    expect(fake.calls.fork).toHaveLength(1);
    expect(fake.files.get(FILE)).toBe('');
    expect(flushRecords(fake)).toMatchObject([{ result: 'unanswered', reason: 'model blocked' }]);
  });

  it('asks nothing and writes nothing for an off-record session', async () => {
    const fake = fakeDollar({ env: { ...ON, OMC_OFF_RECORD: '1' }, messages: withRows([]), usage: usageAt(96500) });
    fake.files.set(`${STATE}/off-record/${SESSION}`, '');
    await turn(hooksWith(), fake);
    await memoryFlushForTests.settled();
    expect([fake.calls.fork.length, fake.files.has(FILE), flushRecords(fake)]).toEqual([0, false, []]);
  });

  it('shadow asks nothing and writes no file, only a record', async () => {
    const fake = fakeDollar({ env: { ...ON, OMC_MEMORY_FLUSH: 'shadow' }, messages: withRows([]), usage: usageAt(96500) });
    await turn(hooksWith(), fake);
    await memoryFlushForTests.settled();
    expect([fake.calls.fork.length, fake.files.has(FILE), flushRecords(fake)]).toMatchObject([0, false, [{ result: 'shadow' }]]);
  });

  it('makes no request below the threshold less 4 000 tokens', async () => {
    const fake = fakeDollar({ env: ON, messages: withRows([]), usage: usageAt(95999) });
    await turn(hooksWith(), fake);
    await memoryFlushForTests.settled();
    expect(fake.calls.fork).toHaveLength(0);
  });

  it('makes no request without the switch, or without the compaction point', async () => {
    const off = fakeDollar({ env: ACTIVE_ENV, messages: withRows([]), usage: usageAt(96500) });
    const noPoint = fakeDollar({ env: { TYPESAFE_API_KEY: 'test-key', HOME: '/home/u', OMC_MEMORY_FLUSH: 'active' }, messages: withRows([]), usage: usageAt(96500) });
    await turn(hooksWith(off), off);
    await turn(hooksWith(noPoint), noPoint);
    await memoryFlushForTests.settled();
    expect([off.calls.fork.length, noPoint.calls.fork.length, off.files.size, noPoint.files.size]).toEqual([0, 0, 0, 0]);
  });

  it('asks again after a compaction the host summary skips, so the cycle is not left marked', async () => {
    const messages = withRows([]);
    const fake = fakeDollar({ env: { ...ACTIVE_ENV, OMC_JEV: 'compaction:shadow', OMC_MEMORY_FLUSH: 'active' }, messages, usage: usageAt(96500) });
    const handlers = hooksWith();
    await turn(handlers, fake);
    await memoryFlushForTests.settled();
    await handlers['session.compact'](fake.$, Object.freeze({ trigger: 'manual', messages }), async () => ({ skip: 'host summary' }));
    await turn(handlers, fake);
    await memoryFlushForTests.settled();
    expect(fake.calls.fork).toHaveLength(2);
  });

  it('writes no facts when a compaction starts while the fork answers, since the answer would be restored one cycle late', async () => {
    const messages = withRows([]);
    let answer;
    const fake = fakeDollar({ env: { ...ACTIVE_ENV, OMC_JEV: 'compaction', OMC_MEMORY_FLUSH: 'active' }, messages, usage: usageAt(96500), fork: () => new Promise((resolve) => { answer = resolve; }) });
    const handlers = hooksWith();
    await turn(handlers, fake);
    for (let i = 0; i < 100 && fake.calls.fork.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    await handlers['session.compact'](fake.$, Object.freeze({ trigger: 'manual', messages }), async () => ({ messages: [{ role: 'user', text: 'SUMMARY', toolUses: [] }] }));
    answer({ isAnswered: true, text: '- decision: keep the module' });
    await memoryFlushForTests.settled();
    expect([fake.files.get(FILE), flushRecords(fake)]).toMatchObject(['', [{ result: 'late' }]]);
  });

  it('empties the file of the previous cycle when a new active cycle starts, so an unanswered request leaves no old facts', async () => {
    const fake = fakeDollar({ env: ON, messages: withRows([]), usage: usageAt(96500), fork: () => ({ isAnswered: false, reason: 'model blocked' }) });
    fake.files.set(FILE, `${MEMORY_FLUSH_HEADER}\n- decision: from the previous cycle`);
    await turn(hooksWith(), fake);
    await memoryFlushForTests.settled();
    expect(memoryFlushBlock(fake.files.get(FILE))).toBeNull();
    expect(flushRecords(fake)).toMatchObject([{ result: 'unanswered' }]);
  });

  it('does nothing on a host without model.fork: no request, no record, and the cycle is not marked', async () => {
    const fake = fakeDollar({ env: ON, messages: withRows([]), usage: usageAt(96500) });
    delete fake.$.model.fork;
    const handlers = hooksWith();
    await turn(handlers, fake);
    await memoryFlushForTests.settled();
    expect([fake.files.has(FILE), flushRecords(fake)]).toEqual([false, []]);
    fake.$.model.fork = async (opts) => { fake.calls.fork.push(opts); return { isAnswered: true, text: '- decision: keep the module' }; };
    await turn(handlers, fake);
    await memoryFlushForTests.settled();
    expect([fake.calls.fork, fake.files.has(FILE)]).toMatchObject([[{ prompt: expect.stringMatching(/At most 8 points/) }], true]);
  });

  it('asks below the host threshold when the own threshold is lower, and not below the own one less 4 000 tokens', async () => {
    const env = { ...ON, OMC_JEV_COMPACT_AT_PERCENT: '60' };
    const low = fakeDollar({ env, messages: withRows([]), usage: hostUsage(115000) });
    const near = fakeDollar({ env, messages: withRows([]), usage: hostUsage(118000) });
    await turn(hooksWith(), low);
    await memoryFlushForTests.settled();
    await turn(hooksWith(), near);
    await memoryFlushForTests.settled();
    expect([low.calls.fork.length, near.calls.fork.length, near.calls.compact, near.files.has(FILE)]).toEqual([0, 1, 0, true]);
  });

  it('waits for the facts before its own compaction when one turn passes both thresholds', async () => {
    let answer;
    const fake = fakeDollar({
      env: { ...ON, OMC_JEV_COMPACT_AT_PERCENT: '60' },
      messages: withRows([], 40, { chars: 5000 }),
      usage: hostUsage(125000),
      fork: () => new Promise((resolve) => { answer = resolve; }),
    });
    const handlers = hooksWith();
    await turn(handlers, fake);
    for (let i = 0; i < 100 && fake.calls.fork.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    expect([fake.calls.fork.length, fake.calls.compact]).toEqual([1, 0]);
    answer({ isAnswered: true, text: '- decision: keep the module' });
    await memoryFlushForTests.settled();
    expect([fake.files.has(FILE), flushRecords(fake)]).toMatchObject([true, [{ result: 'saved' }]]);
    await turn(handlers, fake);
    expect(fake.calls.compact).toBe(1);
  });

  it('a compaction of a subagent and the precompute do not ask a second time in the cycle', async () => {
    const messages = withRows([]);
    const fake = fakeDollar({ env: ON, messages, usage: usageAt(96500) });
    const handlers = hooksWith();
    await turn(handlers, fake);
    await memoryFlushForTests.settled();
    await handlers['session.compact'](fake.$, Object.freeze({ trigger: 'manual', messages, agentId: 'sub-1' }), async () => ({ messages: [{ role: 'user', text: 'SUMMARY', toolUses: [] }] }));
    await turn(handlers, fake);
    await memoryFlushForTests.settled();
    await handlers['session.compact'](fake.$, Object.freeze({ trigger: 'precompute', messages }), async () => ({}));
    await turn(handlers, fake);
    await memoryFlushForTests.settled();
    expect(fake.calls.fork).toHaveLength(1);
  });

  it('a new session starts a new cycle and asks again', async () => {
    const fake = fakeDollar({ env: ON, messages: withRows([]), usage: usageAt(96500) });
    const handlers = hooksWith();
    await turn(handlers, fake);
    await memoryFlushForTests.settled();
    await handlers['session.start'](fake.$, Object.freeze({ source: 'startup', session_id: SESSION }), async () => ({}));
    await turn(handlers, fake);
    await memoryFlushForTests.settled();
    expect(fake.calls.fork).toHaveLength(2);
  });
});

describe('promptSectionModeOf', () => {
  it('reads probe and 1 in any case and with surrounding spaces; anything else is off', () => {
    expect([' Probe ', ' 1 ', 'PROBE', '0', 'on', 'active', '', undefined].map(promptSectionModeOf)).toEqual(['probe', 'on', 'probe', 'off', 'off', 'off', 'off', 'off']);
  });
});

describe('the memory section of the system prompt (OMC_COMPACT_MEMORY_PROMPT)', () => {
  // A synthetic host text of exactly 3 200 characters and a pin for it: the short text keeps every clause the pin lists.
  const SECTION = 'memory';
  const CLAUSES = ['routing of the roots', 'frontmatter contract', 'deduplication', 'team and credential rules'];
  const HEAD = `Memory. Keep ${CLAUSES.join(', ')}. `;
  const FILLER = 'An example that repeats the rule at length. ';
  const HOST_TEXT = (HEAD + FILLER.repeat(Math.floor((3200 - HEAD.length) / FILLER.length))).padEnd(3200, 'x');
  const SHA = createHash('sha256').update(HOST_TEXT).digest('hex');
  const SHORT = `Memory. Keep ${CLAUSES.join(', ')}.`;
  const PINS = [{ name: SECTION, sha256: SHA, markers: CLAUSES, text: SHORT }];
  const ROWS = `${STATE}/prompt-sections/sess-1.jsonl`;
  const HOME = { HOME: '/home/u' };
  const hostAnswer = (e) => ({ text: `host: ${e.text}` });
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  let hooks;

  beforeEach(() => { hooks = hooksWith(); promptSectionForTests.pins(PINS); });
  afterEach(() => { promptSectionForTests.pins(PROMPT_SECTION_PINS); });
  const ask = (fake, name, text) => hooks['prompt.section'](fake.$, { name, text }, hostAnswer);
  const rowsOf = (fake) => (fake.files.get(ROWS) ?? '').split('\n').filter(Boolean).map((line) => JSON.parse(line));

  it('the host text of the fixture is 3 200 characters, and compactMemorySection gives the short text only for the pinned name and SHA-256 that keeps every clause', () => {
    expect(HOST_TEXT).toHaveLength(3200);
    expect([
      compactMemorySection(SECTION, SHA, PINS),
      compactMemorySection(SECTION, sha('other'), PINS),
      compactMemorySection('env_info', SHA, PINS),
      compactMemorySection(SECTION, SHA, [{ ...PINS[0], text: 'Memory.' }]),
      compactMemorySection(SECTION, SHA, []),
    ]).toEqual([SHORT, null, null, null, null]);
  });

  it('with 1, a pinned section gets its short text, shorter than the host text and keeping every clause', async () => {
    const fake = fakeDollar({ env: { ...HOME, OMC_COMPACT_MEMORY_PROMPT: '1' } });
    const out = await ask(fake, SECTION, HOST_TEXT);
    expect(out).toEqual({ text: SHORT });
    expect(out.text.length).toBeLessThan(HOST_TEXT.length);
    for (const clause of CLAUSES) expect(out.text).toContain(clause);
  });

  it('with 1 and an empty pin table, every section is left as the host sent it and nothing is written', async () => {
    promptSectionForTests.pins(PROMPT_SECTION_PINS);
    const fake = fakeDollar({ env: { ...HOME, OMC_COMPACT_MEMORY_PROMPT: '1' } });
    expect(await ask(fake, SECTION, HOST_TEXT)).toEqual(hostAnswer({ text: HOST_TEXT }));
    expect(fake.files.size).toBe(0);
  });

  it('a changed text of the pinned section is left as the host sent it, and one section_changed row is written per session', async () => {
    const fake = fakeDollar({ env: { ...HOME, OMC_COMPACT_MEMORY_PROMPT: '1' } });
    const changed = `X${HOST_TEXT.slice(1)}`;
    expect(await ask(fake, SECTION, changed)).toEqual(hostAnswer({ text: changed }));
    expect(await ask(fake, SECTION, changed)).toEqual(hostAnswer({ text: changed }));
    expect(rowsOf(fake)).toEqual([{ event: 'section_changed', id: SECTION, bytes: 3200, sha256: sha(changed) }]);
  });

  it('another section leaves the host text and writes nothing', async () => {
    const fake = fakeDollar({ env: { ...HOME, OMC_COMPACT_MEMORY_PROMPT: '1' } });
    expect(await ask(fake, 'env_info', HOST_TEXT)).toEqual(hostAnswer({ text: HOST_TEXT }));
    expect(fake.files.size).toBe(0);
  });

  it('with the switch off, the pinned section is left as the host sent it and nothing is written', async () => {
    const fake = fakeDollar({ env: HOME });
    expect(await ask(fake, SECTION, HOST_TEXT)).toEqual(hostAnswer({ text: HOST_TEXT }));
    expect(fake.files.size).toBe(0);
  });

  it('two sections asked at once are both written, one row each', async () => {
    const fake = fakeDollar({ env: { ...HOME, OMC_COMPACT_MEMORY_PROMPT: 'probe' } });
    await Promise.all([ask(fake, SECTION, HOST_TEXT), ask(fake, 'env_info', 'Environment: linux.')]);
    expect(rowsOf(fake).map((row) => row.id).sort()).toEqual(['env_info', SECTION]);
  });

  it('probe writes one row per section with its name, size and SHA-256, never its text, and leaves every section as the host sent it', async () => {
    const fake = fakeDollar({ env: { ...HOME, OMC_COMPACT_MEMORY_PROMPT: 'probe' } });
    expect(await ask(fake, SECTION, HOST_TEXT)).toEqual(hostAnswer({ text: HOST_TEXT }));
    expect(await ask(fake, 'env_info', 'Environment: linux.')).toEqual(hostAnswer({ text: 'Environment: linux.' }));
    await ask(fake, SECTION, HOST_TEXT);
    expect(rowsOf(fake)).toEqual([
      { event: 'probe', id: SECTION, keys: ['name', 'text'], bytes: 3200, sha256: SHA },
      { event: 'probe', id: 'env_info', keys: ['name', 'text'], bytes: 19, sha256: sha('Environment: linux.') },
    ]);
    expect(fake.files.get(ROWS)).not.toContain('Keep routing');
  });
});
