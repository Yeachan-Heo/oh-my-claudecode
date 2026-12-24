/* global setTimeout, clearTimeout */
/**
 * Tests for hooks/jev-compaction.mjs and OMC_JEV_COMPACT_PRIVATE_PATHS for calls that reach a private path without naming it: through the directory
 * the shell stands in, a relative path, or a Grep, Glob or Read. Each case compacts a conversation through register(on) in the active mode and reads
 * the whole body of every request to Jev and every file the module writes.
 */

import { TextEncoder } from 'node:util';
import { describe, expect, it, vi } from 'vitest';

import { register, withheldWithCopies } from '../../hooks/jev-compaction.mjs';

const ENV = { OMC_JEV: 'compaction:active', TYPESAFE_API_KEY: 'test-key', HOME: '/home/u', OMC_JEV_COMPACT_TARGET: '0.9', OMC_JEV_COMPACT_PRIVATE_PATHS: '~/vault, /data/clients' };
const mark = (i) => `MARK-${i}-END`;

const bash = (command, extra = {}) => ({ tool: 'Bash', input: { command }, ...extra });
const call = (tool, input, extra = {}) => ({ tool, input, ...extra });

// The rows of the calls: a call row and its result row each (a case may give a row of its own, `row`). The result of call i (counted from `from`) holds
// MARK-i-END, unless the case writes its own result with `text(mark)`; `after` is text the host adds at its end.
function turns(calls, from = 0) {
  return calls.flatMap((c, k) => {
    if (c.row) return [c.row];
    const i = from + k;
    const text = c.text ? c.text(mark(i)) : `${mark(i)} ${'v'.repeat(600)}${c.after ?? ''}`;
    return [
      { role: 'assistant', text: `Step ${i}.`, toolUses: [{ tool_use_id: `t${i}`, tool: c.tool, input: c.input }] },
      { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `t${i}`, text, isError: c.isError === true }] },
    ];
  });
}

const handled = (rows) => rows.map((x, k) => Object.freeze({ ...x, handle: x.handle ?? `h${k}` }));
const tail = () => [{ role: 'user', text: 'Go on.', toolUses: [] }, { role: 'assistant', text: 'Done.', toolUses: [] }];

// The calls under test, then reads of absolute paths (they depend on no directory) before the tail, so that a request is always made.
function conversation(calls) {
  const fillers = Array.from({ length: 8 }, (_, k) => call('Read', { file_path: `/work/app/filler-${k}.txt` }));
  return handled([{ role: 'user', text: 'Task: review the work.', toolUses: [] }, ...turns([...calls, ...fillers]), ...tail()]);
}

// The API form of the transcript, which the notifications of background tasks need.
const apiForm = (messages) => messages.map((m) => ({
  role: m.role,
  content: m.role === 'assistant'
    ? [{ type: 'text', text: m.text }, ...m.toolUses.map((u) => ({ type: 'tool_use', id: u.tool_use_id, name: u.tool, input: u.input }))]
    : [...(m.toolResults || []).map((r) => ({ type: 'tool_result', tool_use_id: r.tool_use_id, content: r.text })), ...(m.text ? [{ type: 'text', text: m.text }] : [])],
}));

// One process of the host: register(on) once, then any number of compactions, each of the messages it is given. `start` is the directory the host reports with session.start before the first compaction (the
// directory of the session by default, null for a host that reports none); `cwd` may be changed between compactions; null makes the host throw,
// 'hang' makes it never answer. `jev.model` and `jev.usage` are fields of every answer of Jev besides its scores.
async function host({ env = {}, cwd = '/work/app', start = cwd, score = 3, tokens = 30000, jev = {} } = {}) {
  const e = { ...ENV, ...env };
  const files = new Map();
  const bodies = [];
  let messages = [];
  let current = cwd;
  const cwdRead = vi.fn(async () => {
    if (current === null) throw new Error('no directory');
    if (current === 'hang') return new Promise(() => {});
    return current;
  });
  const $ = {
    env: { get: async (n) => e[n] },
    settings: { read: async () => undefined },
    fs: { read: async (p) => { if (!files.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return files.get(p); }, exists: async (p) => files.has(p), stat: async () => ({ kind: 'file', size: 1, mtimeMs: Date.now(), isLink: false }), write: async (p, t) => { files.set(p, t); }, list: async () => [] },
    http: { fetch: async (url, init) => { bodies.push(init.body); const b = JSON.parse(init.body); return { ok: true, status: 200, headers: {}, text: JSON.stringify({ answers: Object.fromEntries(Object.keys(b.questions).map((q) => [q, { type: 'score', score, confidence: 0.9 }])), ...(jev.model !== undefined ? { model: jev.model } : {}), ...(jev.usage ? { usage: jev.usage } : {}) }) }; } },
    clock: { after: (ms, fn) => { const t = setTimeout(fn, ms); return { cancel: () => clearTimeout(t) }; }, sleep: async () => { throw new Error('sleep'); } },
    session: { id: async () => 'sess-paths', usage: async () => ({ context: { tokens, window: 200000 } }), messages: async (o) => (o?.as === 'api' ? apiForm(messages) : messages), compact: async () => ({}), cwd: cwdRead },
    ui: { log: () => {}, toast: () => {} },
  };
  const handlers = {};
  register((event, hook) => { handlers[event] = hook; });
  if (start !== null) await handlers['session.start']($, Object.freeze({ cwd: start, surface: 'terminal', isInteractive: true }), async (event) => event);
  const compactRows = async (rows, { agentId, summary = { messages: [] }, instructions } = {}) => {
    messages = rows;
    const from = bodies.length;
    const seen = new Set(files.keys());
    const out = await handlers['session.compact']($, Object.freeze({ trigger: 'manual', messages, ...(instructions !== undefined ? { instructions } : {}), ...(agentId ? { agentId } : {}) }), async () => summary);
    const record = [...files.entries()].filter(([p]) => !seen.has(p) && p.includes('compaction-spool')).map(([, t]) => JSON.parse(t)).find((r) => r.event === 'compact');
    return { out, record, body: bodies.slice(from).join('\n'), written: [...files.entries()].filter(([p]) => !seen.has(p)).map(([, t]) => t).join('\n'), messages, cwdRead };
  };
  return { compact: compactRows, setCwd: (dir) => { current = dir; }, $, handlers, files, bodies, load: (rows) => { messages = rows; } };
}

async function compact(calls, { messages = conversation(calls), ...options } = {}) {
  return (await host(options)).compact(messages, options);
}

// Compacts the calls and expects the results of `held` in no request and no file, and the results of every other call under test in a request.
async function expectHeld(calls, held, options) {
  const run = await compact(calls, options);
  expect(run.record).toMatchObject({ result: 'jev' });
  calls.forEach((c, i) => {
    const label = `call ${i}: ${c.tool} ${JSON.stringify(c.input)}`;
    if (held.includes(i)) {
      expect(run.body, label).not.toContain(mark(i));
      expect(run.written, label).not.toContain(mark(i));
    } else expect(run.body, label).toContain(mark(i));
  });
  return run;
}

describe('private paths in the file and search tools', () => {
  const inside = bash('cd /data/clients');

  it.each([
    ['Read of a relative path', call('Read', { file_path: 'list.csv' })],
    ['Edit of a relative path', call('Edit', { file_path: './list.csv', old_string: 'a', new_string: 'b' })],
    ['Write of a relative path', call('Write', { file_path: 'new.csv', content: 'a' })],
    ['MultiEdit of a relative path', call('MultiEdit', { file_path: 'list.csv', edits: [] })],
    ['NotebookEdit of a relative path', call('NotebookEdit', { notebook_path: 'a.ipynb', new_source: 'a' })],
    ['Grep without a path', call('Grep', { pattern: 'key' })],
    ['Grep of a relative path', call('Grep', { pattern: 'key', path: 'reports' })],
    ['Glob without a path', call('Glob', { pattern: '*.csv' })],
    ['LS of a relative path', call('LS', { path: '.' })],
  ])('holds a %s from inside the directory', async (_label, use) => {
    await expectHeld([inside, use], [0, 1]);
  });

  
  it('expands ~ in the paths of the tools against an entry written in full', async () => {
    const env = { OMC_JEV_COMPACT_PRIVATE_PATHS: '/home/u/vault' };
    await expectHeld([call('Read', { file_path: '~/vault/a.md' }), call('Grep', { pattern: 'k', path: '~/vault' }), call('Glob', { pattern: '~/vault/**' }), bash('cat ~/vault/b.md'), bash('cat $HOME/vault/c.md'), bash('cat ${HOME}/vault/d.md'), bash('cat /home/u/x/../vault/e.md')], [0, 1, 2, 3, 4, 5, 6], { env });
  });

  it('holds a Grep whose pattern names a private path, as written or escaped, as a shell search that names it', async () => {
    const calls = [
      call('Grep', { pattern: '/data/clients', path: '/work/app' }),
      call('Grep', { pattern: '\\/data\\/clients\\/a', path: '/work/app' }),
      call('Grep', { pattern: '~/vault' }),
      bash('grep -r /data/clients /work/app'),
    ];
    await expectHeld(calls, [0, 1, 2, 3]);
    await expectHeld([call('Grep', { pattern: 'my\\.files', path: '/work/app' })], [0], { env: { OMC_JEV_COMPACT_PRIVATE_PATHS: 'my.files' } });
    // The default secret paths do not apply to a pattern: a search for a name is no read of the file.
    await expectHeld([call('Grep', { pattern: '\\.env', path: '/work/app' }), call('Grep', { pattern: 'clients' })], []);
  });
});

describe('a tool named like a property of an object', () => {
  // A tool name comes from the transcript. It is an unknown tool (no field list of its own), so its input is checked in every field; the call
  // of a name such as constructor must not fail the compaction.
  it.each(['__proto__', 'constructor', 'toString', 'hasOwnProperty'])('checks the input of a tool named %s for a secret path and sends a public one', async (tool) => {
    await expectHeld([call(tool, { pattern: '/home/u/.ssh/id_rsa' }), call(tool, { query: 'public words' })], [0]);
  });
});

describe('without OMC_JEV_COMPACT_PRIVATE_PATHS', () => {
  it('reads no directory, sends every result and writes the traces as before', async () => {
    const calls = [bash('cd /data/clients'), bash('cat list.csv'), call('Grep', { pattern: '/data/clients' }), call('Read', { file_path: 'a.txt' }), call('Agent', { description: 'x', prompt: 'y' })];
    const run = await expectHeld(calls, [], { env: { OMC_JEV_COMPACT_PRIVATE_PATHS: undefined } });
    expect(run.cwdRead).not.toHaveBeenCalled();
    expect(run.record).toMatchObject({ secret_skipped: 0, secret_held: 0 });
    expect(run.written).not.toContain('private path');
  });

  it('writes no mark in a trace and reads no directory when the host summarizes', async () => {
    const session = await host({ score: 0, env: { OMC_JEV_COMPACT_PRIVATE_PATHS: undefined, OMC_JEV_COMPACT_TARGET: '0.1' } });
    await session.compact(handled([{ role: 'user', text: 'Task.', toolUses: [] }, ...tail()]));
    const run = await session.compact(conversation([bash('cd /data/clients && ls'), bash('cd /work/app')]));
    expect(run.record).toMatchObject({ result: 'jev' });
    const traces = run.out.messages.flatMap((m) => (m.text || '').split('\n')).filter((l) => l.startsWith('[compacted] Bash(cd'));
    expect(traces).toHaveLength(2);
    for (const line of traces) expect(line).toMatch(/ chars removed$/);
    expect(run.cwdRead).not.toHaveBeenCalled();
  });
});

describe('copied text in long inputs', () => {
  
  it('compares a long input word without a slash in linear time', async () => {
    const IDENT = 'ZIRKA-4471-qm';
    const calls = [
      { ...call('Read', { file_path: '/data/clients/today.md' }), text: () => `today: ${IDENT} ${'v'.repeat(600)}` },
      call('Write', { file_path: '/work/app/big.txt', content: 'a'.repeat(100_000) }),
      call('Grep', { pattern: 'r', path: '/work/app/a.txt' }),
    ];
    const started = Date.now();
    const run = await compact(calls, { score: 1 });
    expect(run.record).toMatchObject({ result: 'jev' });
    expect(Date.now() - started).toBeLessThan(5000);
  }, 30000);
});

// Score 0 and a low target: the public results before the tail give way to traces.
const TRACING = { score: 0, env: { OMC_JEV_COMPACT_TARGET: '0.1' } };

// The conversation after a compaction: the rows it installed (without the old tail), the new calls with ids from `from`, reads of public files and a new tail.
const followed = (run, calls, from, rows = run.out.messages) => {
  const fillers = Array.from({ length: 8 }, (_, k) => call('Read', { file_path: `/work/app/filler-${from}-${k}.txt` }));
  return handled([...rows.slice(0, -2), ...turns([...calls, ...fillers], from), ...tail()]);
};

// The result of call i is in no request and no file when `held` names it, else in a request.
const expectSent = (run, calls, from, held) => {
  expect(run.record).toMatchObject({ result: 'jev' });
  calls.forEach((c, k) => {
    if (c.row) return;
    const label = `call ${from + k}: ${c.tool} ${JSON.stringify(c.input)}`;
    if (held.includes(k)) {
      expect(run.body, label).not.toContain(mark(from + k));
      expect(run.written, label).not.toContain(mark(from + k));
    } else expect(run.body, label).toContain(mark(from + k));
  });
};

const typedByUser = (text) => ({ row: { role: 'user', text, toolUses: [] } });
const traceRows = (run) => run.out.messages.filter((m) => m.role === 'assistant' && m.text.includes('[compacted] '));
const rowWith = (run, part) => traceRows(run).find((m) => m.text.includes(part))?.text;
const lineWith = (run, part) => rowWith(run, part)?.split('\n').find((l) => l.includes(part));

describe('a directory is inside an entry only from a whole segment', () => {

  it.each([
    ['the directory of an entry', '~/notes', '/home/u/notes'],
    ['a directory under it', '/data/clients', '/data/clients/2026'],
    ['a segment that is an entry without a slash', 'secrets', '/home/u/secrets/prod'],
    ['the segments of an entry of two', 'team/secrets', '/srv/team/secrets'],
    ['the same path on a Windows drive', '/data/clients', 'C:\\Data\\Clients\\2026'],
    ['the same path on a drive in the shell of Git for Windows', '/data/clients', '/c/data/clients'],
    ['the same path on a mounted drive', '/data/clients', '/mnt/c/data/clients/2026'],
    ['every directory when the entry is the root', '/', '/work/app'],
    ['a drive', 'C:\\', 'C:\\Work'],
  ])('holds the results of %s', async (_label, entry, cwd) => {
    await expectHeld([bash('cat index')], [0], { cwd, env: { OMC_JEV_COMPACT_PRIVATE_PATHS: entry } });
  });

  });

describe('a private path of the list spelled with a drive letter in the Git Bash or WSL form', () => {
  it('holds a relative Read of the listed folder from its Git Bash or WSL directory, and a Grep of the folder above it', async () => {
    const env = { OMC_JEV_COMPACT_PRIVATE_PATHS: 'C:\\Users\\u\\Ledger' };
    await expectHeld([call('Read', { file_path: 'Ledger/q3.csv' })], [0], { cwd: '/mnt/c/Users/u', env });
    await expectHeld([call('Read', { file_path: 'Ledger/q3.csv' })], [0], { cwd: '/c/Users/u', env });
    // The hook holds a Grep above an entry only when its result names a path under it, so the result names Ledger/q3.csv.
    await expectHeld([call('Grep', { pattern: 'k', path: '/c/Users/u' }, { text: (m) => `Ledger/q3.csv:1:k ${m} ${'v'.repeat(600)}` })], [0], { env });
  });
  it('holds a Read and a Grep of such a path', async () => {
    await expectHeld([call('Read', { file_path: '/c/data/clients/a.md' }), call('Read', { file_path: '/mnt/c/Data/Clients/b.md' }), call('Grep', { pattern: 'k', path: '/mnt/c/data/clients' })], [0, 1, 2], { env: { OMC_JEV_COMPACT_PRIVATE_PATHS: 'C:\\Data\\Clients' } });
  });
});

describe('a host that never tells the directory', () => {
  it('is given only a moment', async () => {
    const session = await host({ cwd: 'hang' });
    const started = Date.now();
    const one = await session.compact(conversation([bash('cat build.log')]));
    expect(one.record).toMatchObject({ result: 'jev' });
    expect(Date.now() - started).toBeLessThan(1500);
    const again = Date.now();
    await session.compact(handled([{ role: 'user', text: 'Task.', toolUses: [] }, ...tail()]));
    expect(Date.now() - again).toBeLessThan(1500);
  });
});

describe('a private path in the text of Jev and of the host', () => {
  it.each([
    ['a model that names a private path', 'jev-latest (/data/clients/x)', '[line omitted: secret path]'],
    ['a model whose second line names a private path', 'jev-latest\n/data/clients/x', 'jev-latest [line omitted: secret path]'],
    ['a model that names no private path', 'jev-latest', 'jev-latest'],
  ])('is left out of the record of the usage of Jev under %s', async (_label, model, expected) => {
    const run = await compact([call('Read', { file_path: '/data/clients/list.csv' }), bash('cat notes.txt')], { env: { OMC_JEV_COMPACT_JEV_USAGE: 'active' }, jev: { model, usage: { input_tokens: 120, output_tokens: 30 } } });
    expect(run.record).toMatchObject({ result: 'jev', requests: 1, jev_usage: [{ model: expected, input_tokens: 120, output_tokens: 30 }] });
    expect(run.written).not.toContain('/data/clients');
  }, 20000);

  it('is left out of the record of the usage without the switch of Jev too', async () => {
    const run = await compact([bash('cat /data/clients/list.csv'), bash('cat notes.txt')], { env: {}, jev: { model: 'jev-latest (/data/clients/x)' } });
    expect(run.record).toMatchObject({ result: 'jev', requests: 1, jev_usage: [{ model: '[line omitted: secret path]', input_tokens: null, output_tokens: null, cost_usd: null }] });
    expect(run.written).not.toContain('/data/clients');
  }, 20000);

  it.each([
    ['an error of the host', () => { throw new Error("EACCES: permission denied, open '/data/clients/state/x.json'"); }, 'host_error'],
    ['the text of a skip of the host', async () => ({ skip: 'compaction skipped: transcript at /data/clients/state/transcript.jsonl is locked' }), 'host_skipped'],
  ])('is left out of the detail of the own threshold under %s', async (_label, answer, reason) => {
    const session = await host({ env: { OMC_JEV_COMPACT_AT_PERCENT: '60' }, tokens: 190000 });
    session.$.session.compact = answer;
    const seen = new Set(session.files.keys());
    const reads = Array.from({ length: 40 }, (_, k) => call('Read', { file_path: `/work/app/notes-${k}.txt` }, { text: (m) => `${m} ${'v'.repeat(5000)}` }));
    session.load(handled([{ role: 'user', text: 'Task.', toolUses: [] }, ...turns(reads), { role: 'user', text: 'Good, now sum up the results.', toolUses: [] }, { role: 'assistant', text: 'Summary: done.', toolUses: [] }]));
    const out = await session.handlers['turn.complete'](session.$, { isAborted: false }, async () => 'ok');
    expect(out).toBe('ok');
    const record = [...session.files.entries()].filter(([p]) => !seen.has(p)).map(([, t]) => JSON.parse(t)).find((r) => r.event === 'own_threshold');
    expect(record).toMatchObject({ result: 'rejected', reason, detail: '[line omitted: secret path]' });
    expect([...session.files.entries()].filter(([p]) => !seen.has(p)).map(([, t]) => t).join('\n')).not.toContain('/data/clients');
  }, 20000);
});

describe('a verdict of an earlier pass with the verdicts off', () => {
  const allText = (out) => (out?.messages ?? []).map((m) => m.text ?? '').join('\n');
  const digits = '48291305'; // a run of 8 with a digit, the shortest quotation the comparison recognizes
  const body = `Report: ${'w'.repeat(2400)} PIN ${digits} ${'w'.repeat(2600)}`;
  const calls = [
    bash('cd /home/u/vault'),
    { ...call('Read', { file_path: '/home/u/vault/today.md' }), text: () => `today: PIN ${digits} ${'v'.repeat(600)}` },
    { row: Object.freeze({ role: 'assistant', text: body, toolUses: [], handle: 'blk' }) },
  ];
  const withBlocks = { ...ENV, OMC_JEV_COMPACT_BLOCKS: 'active' };

  it('a first compaction without the list asks about the block and writes its verdict file', async () => {
    const s = await host({ score: 1 });
    s.$.env.get = async (n) => ({ ...withBlocks, OMC_JEV_COMPACT_PRIVATE_PATHS: '' })[n];
    const first = await s.compact(conversation(calls));
    expect(first.record).toMatchObject({ result: 'jev' });
    const verdicts = [...s.files.entries()].filter(([p]) => p.includes('/verdict-block-'));
    expect(verdicts.length).toBeGreaterThan(0);
    expect(verdicts.some(([, t]) => t.includes('"level":1'))).toBe(true);
    expect(first.written).toContain('"level":1');
  });

  it('a second compaction with the verdicts off does not move a block that quotes a result this compaction withholds', async () => {
    const s = await host({ score: 1 });
    const list = ENV.OMC_JEV_COMPACT_PRIVATE_PATHS;
    s.$.env.get = async (n) => ({ ...withBlocks, OMC_JEV_COMPACT_PRIVATE_PATHS: list })[n];
    // The first compaction sees no withheld result: the block is asked about and its verdict file is written (under this list).
    await s.compact(conversation([calls[2]]));
    const verdicts = [...s.files.entries()].filter(([p]) => p.includes('/verdict-block-'));
    expect(verdicts.length).toBeGreaterThan(0);
    expect(verdicts.some(([, t]) => t.includes('"level":1'))).toBe(true);
    // The second compaction adds the calls that read the vault file: the result is withheld, the stale verdict file names the block again, and the block quotes the result.
    s.$.env.get = async (n) => ({ ...withBlocks, OMC_JEV_COMPACT_PRIVATE_PATHS: list, OMC_JEV_COMPACT_VERDICTS: 'off' })[n];
    const second = await s.compact(conversation(calls));
    expect(second.record).toMatchObject({ result: 'jev' });
    expect(second.record.blocks).toMatchObject({ moved: 0, secret: 1 });
    expect(second.written).not.toContain(digits); // no file holds the quoted result
    expect(allText(second.out)).toContain(`PIN ${digits}`); // the block stays word for word in the conversation
  });
});

describe('withheld results past the quotation limit', () => {
  const allText = (out) => (out?.messages ?? []).map((m) => m.text ?? '').join('\n');
  // QUOTE_MAX_CHARS of hooks/jev-compaction.mjs, which the module does not export, so the number stands here; the cases at and below it show the boundary the branch turns on.
  const LIMIT = 500000;
  // The block shares no character with the withheld results (letters only, no digits): only the branch over the limit itself may hold it.
  const body = `Report: ${'u'.repeat(2400)} overview ${'u'.repeat(2600)}`;
  const bulk = (len) => ({ ...call('Read', { file_path: '/home/u/vault/bulk-0.txt' }), text: () => 'x'.repeat(len) });
  // the empty result of the change of directory keeps the withheld total at the length of the bulk result alone (a default result would add its own 601 chars)
  const callsOf = (len) => [bulk(len), { row: Object.freeze({ role: 'assistant', text: body, toolUses: [], handle: 'blk' }) }];

  it.each([
    // past the limit every block counts as quoting one of the withheld results, whatever its words: an unrelated block is held like one that quotes.
    ['holds an unrelated block past the limit', LIMIT + 1000, false],
    // at and below the limit the comparison runs for real: an unrelated block goes to Jev for its verdict.
    ['still asks about an unrelated block at the limit itself', LIMIT, true],
    ['still asks about an unrelated block just below the limit', LIMIT - 1, true],
  ])('%s', async (_label, len, movable) => {
    const s = await host({ score: 1, env: { OMC_JEV_COMPACT_BLOCKS: 'active' } });
    const run = await s.compact(conversation(callsOf(len)));
    expect(run.record).toMatchObject({ result: 'jev' });
    // The verdict pass decides: past the limit the block is never asked about and moves nowhere; at and below the limit it goes to Jev and moves to its file.
    expect(run.record.blocks).toMatchObject({ moved: movable ? 1 : 0 });
    // Held past the limit: never asked about, no verdict file, stays word for word; at and below the limit: asked about, its verdict file written.
    const verdictFiles = [...s.files.entries()].filter(([p]) => p.includes('/verdict-block-'));
    expect(verdictFiles.length > 0).toBe(movable);
    expect(verdictFiles.some(([, t]) => t.includes('"level":1'))).toBe(movable); // a real verdict of Jev, not the hold
    if (movable) expect(run.written).toContain('Report: uu'); // the block moved to its file
    if (!movable) expect(allText(run.out)).toContain('Report: uu'); // the block stays word for word in the conversation
  }, 20000);
});

describe('a user message that quotes a withheld result in the task of a request', () => {
  const IDENT = 'ZIRKA-4471-qm';
  const PLAIN = 'Keep the whole overview as the base of the plan.';
  const block = `Report: ${'w'.repeat(2400)} summary ${'w'.repeat(2600)}`;
  const calls = [
    bash('cd /home/u/vault'),
    { ...call('Read', { file_path: '/home/u/vault/today.md' }), text: () => `today: ${IDENT} ${'v'.repeat(600)}` },
    { row: Object.freeze({ role: 'assistant', text: block, toolUses: [], handle: 'blk' }) },
    call('Grep', { pattern: 'r', path: '/work/app/a.txt' }),
    call('Grep', { pattern: 's', path: '/work/app/b.txt' }),
  ];
  // The rows of the conversation with the quoting message and a plain one as the last two rows, so that userTask copies both into the task of the requests.
  const rows = () => handled([
    ...conversation(calls).slice(0, -2),
    Object.freeze({ role: 'user', text: `The number I meant is ${IDENT}. Go on from there.`, toolUses: [], handle: 'quote' }),
    Object.freeze({ role: 'user', text: PLAIN, toolUses: [], handle: 'plain' }),
  ]);

  it('goes out in no request and no file, and a message that quotes nothing stays in the task', async () => {
    const run = await compact(calls, { score: 1, env: { OMC_JEV_COMPACT_BLOCKS: 'active' }, messages: rows() });
    expect(run.record).toMatchObject({ result: 'jev' });
    expect(run.record.blocks?.verdicts?.asked ?? 0).toBeGreaterThan(0); // a question about the block went out, with the task in its header
    expect(run.body).not.toContain(IDENT);
    expect(run.written).not.toContain(IDENT);
    expect(run.body).toContain(PLAIN);
  });

  it('holds a quotation back when the tail keeps the withheld result, while older results are scored', async () => {
    const early = Array.from({ length: 8 }, (_, k) => call('Read', { file_path: `/work/app/early-${k}.txt` }));
    const late = [{ ...call('Read', { file_path: '/home/u/vault/today.md' }), text: () => `today: ${IDENT} ${'v'.repeat(600)}` }];
    // The read of the vault and the two messages after it are the last six rows: the tail keeps the result, so it is no candidate.
    const messages = handled([
      { role: 'user', text: 'Task: review the work.', toolUses: [] },
      ...turns(early),
      ...turns(late, early.length),
      { role: 'user', text: `The number I meant is ${IDENT}. Go on from there.`, toolUses: [], handle: 'quote' },
      { role: 'user', text: PLAIN, toolUses: [], handle: 'plain' },
    ]);
    const run = await compact([], { score: 1, messages });
    expect(run.record).toMatchObject({ result: 'jev' });
    expect(run.body).toContain(mark(0)); // an older result went out to be scored
    expect(run.body).not.toContain(IDENT);
    expect(run.written).not.toContain(IDENT);
    expect(run.body).toContain(PLAIN);
  });

  it.each([
    ['read in the private directory', [bash('cd /data/clients'), { ...bash('cat .env'), text: () => `KEY=${IDENT} ${'v'.repeat(600)}` }]],
    ['named under the private path', [{ ...call('Read', { file_path: '/data/clients/.env' }), text: () => `KEY=${IDENT} ${'v'.repeat(600)}` }]],
  ])('holds a quotation back when a secret-path rule withholds the private result as well (%s)', async (_label, calls) => {
    const messages = handled([
      ...conversation(calls).slice(0, -2),
      { role: 'user', text: `The number I meant is ${IDENT}. Go on from there.`, toolUses: [], handle: 'quote' },
      { role: 'user', text: PLAIN, toolUses: [], handle: 'plain' },
    ]);
    const run = await compact(calls, { score: 1, messages });
    expect(run.record).toMatchObject({ result: 'jev' });
    expect(run.body).not.toContain(IDENT);
    expect(run.body).toContain(PLAIN);
  });

  it('does not archive a later public call that copies the withheld result', async () => {
    const calls = [
      { ...call('Read', { file_path: '/data/clients/today.md' }), text: () => `today: ${IDENT} ${'v'.repeat(600)}` },
      { ...call('Write', { file_path: '/work/app/copy.txt', content: IDENT }), text: () => `${IDENT} ${'p'.repeat(20000)}` },
      call('Grep', { pattern: 'r', path: '/work/app/a.txt' }),
    ];
    const run = await compact(calls, { score: 3, env: { OMC_JEV_COMPACT_ARCHIVE: 'active' } });
    expect(run.record).toMatchObject({ result: 'jev' });
    expect(run.written).not.toContain(IDENT);
    expect(run.body).not.toContain(IDENT);
  });

  
  it('does not take a path shared by a withheld result and a property name of a later input for a copy', async () => {
    const where = '/work/app/out/run-20261201-abcdefghijklmnopqrstuvwx/summary.md';
    const calls = [
      { ...call('Read', { file_path: '/data/clients/report.md' }), text: () => `report saved in ${where}\n${'v'.repeat(600)}` },
      call('project_memory_write', { memory: { [where]: 'ok' } }),
      call('Grep', { pattern: 'r', path: '/work/app/a.txt' }),
    ];
    const run = await compact(calls, { score: 1 });
    expect(run.record).toMatchObject({ result: 'jev' });
    expect(run.body).toContain(mark(1));
  });

  it('holds a quotation back when the task masks a secret-shaped part of it', async () => {
    const quoted = `leftprivatecharsXX api_key=ABCD1234 rightprivatecharsYY`;
    const calls = [{ ...call('Read', { file_path: '/home/u/vault/today.md' }), text: () => `${quoted} ${'v'.repeat(600)}` }, call('Grep', { pattern: 'r', path: '/work/app/a.txt' }), call('Grep', { pattern: 's', path: '/work/app/b.txt' })];
    const messages = handled([
      ...conversation(calls).slice(0, -2),
      { role: 'user', text: `See: ${quoted}`, toolUses: [], handle: 'quote' },
      { role: 'user', text: PLAIN, toolUses: [], handle: 'plain' },
    ]);
    const run = await compact(calls, { score: 1, messages });
    expect(run.record).toMatchObject({ result: 'jev' });
    expect(run.body).not.toContain('leftprivatecharsXX');
    expect(run.body).toContain(PLAIN);
  });

  it.each([
    ['a secret file', 'leftprivatecharsXX\n.env\nrightprivatecharsYY'],
    ['a private directory', 'leftprivatecharsXX\n/data/clients/x\nrightprivatecharsYY'],
  ])('holds a quotation back when the task omits a line of it that names %s', async (_label, quoted) => {
    const calls = [{ ...call('Read', { file_path: '/home/u/vault/today.md' }), text: () => `${quoted} ${'v'.repeat(600)}` }, call('Grep', { pattern: 'r', path: '/work/app/a.txt' }), call('Grep', { pattern: 's', path: '/work/app/b.txt' })];
    const messages = handled([
      ...conversation(calls).slice(0, -2),
      { role: 'user', text: quoted, toolUses: [], handle: 'quote' },
      { role: 'user', text: PLAIN, toolUses: [], handle: 'plain' },
    ]);
    const plain = handled([...conversation(calls).slice(0, -2), { role: 'user', text: PLAIN, toolUses: [], handle: 'plain' }]);
    for (const [label, sent, instructions] of [['message', messages, undefined], ['instructions', plain, `Summarize.\n${quoted}`]]) {
      const run = await compact(calls, { score: 1, messages: sent, instructions });
      expect(run.record, label).toMatchObject({ result: 'jev' });
      expect(run.body, label).not.toContain('leftprivatecharsXX');
      expect(run.body, label).not.toContain('rightprivatecharsYY');
      expect(run.body, label).toContain(PLAIN);
    }
  });

  it('holds the /compact instructions back when they quote the result', async () => {
    const run = await compact(calls, { score: 1, env: { OMC_JEV_COMPACT_BLOCKS: 'active' }, messages: rows(), instructions: `Summarize the work. The number I meant is ${IDENT}.` });
    expect(run.record).toMatchObject({ result: 'jev' });
    expect(run.body).not.toContain(IDENT);
    expect(run.written).not.toContain(IDENT);
    expect(run.body).toContain(PLAIN); // the message that quotes nothing stays in the task beside the dropped instructions
  });

  it('holds the quoting message out of the pass that fills the verdicts before the own request to compact', async () => {
    // A transcript whose removable results are worth a compaction (the own threshold asks), with the withheld result of the vault read in it.
    const big = Array.from({ length: 40 }, (_, k) => call('Read', { file_path: `/work/app/notes-${k}.txt` }, { text: (m) => `${m} ${'v'.repeat(5000)}` }));
    const s = await host({ env: { OMC_JEV_COMPACT_BLOCKS: 'active', OMC_JEV_COMPACT_AT_PERCENT: '60' }, tokens: 190000 });
    const compacts = [];
    s.$.session.compact = async () => { compacts.push(true); return {}; };
    s.load(handled([{ role: 'user', text: 'Task: review the work.', toolUses: [] }, ...turns([...calls, ...big]), ...rows().slice(-2)]));
    const out = await s.handlers['turn.complete'](s.$, { isAborted: false }, async () => 'ok');
    expect(out).toBe('ok');
    expect(compacts).toHaveLength(1); // the own threshold asked the host, so the pass ran before it
    const fill = [...s.files.entries()].filter(([p]) => p.includes('compaction-spool')).map(([, t]) => JSON.parse(t)).find((r) => r.event === 'verdicts_fill');
    expect(fill?.asked ?? 0).toBeGreaterThan(0); // a question about the block went out, with the task of the pass in its header
    expect(s.bodies.join('\n')).not.toContain(IDENT);
  }, 20000);

  it.each([
    ['the pass that fills the verdicts', { OMC_JEV_COMPACT_BLOCKS: 'active', OMC_JEV_COMPACT_AT_PERCENT: '60' }],
    ['a compaction with the full input', { OMC_JEV_COMPACT_BLOCKS: 'active', OMC_JEV_COMPACT_FULL_INPUT: 'active' }],
  ])('holds a quotation with a line the task omits out of %s', async (label, env) => {
    const quoted = 'leftprivatecharsXX\n/data/clients/x\nrightprivatecharsYY';
    const source = [{ ...call('Read', { file_path: '/home/u/vault/today.md' }), text: () => `${quoted} ${'v'.repeat(600)}` }, { row: Object.freeze({ role: 'assistant', text: block, toolUses: [], handle: 'blk' }) }];
    const big = Array.from({ length: 40 }, (_, k) => call('Read', { file_path: `/work/app/notes-${k}.txt` }, { text: (m) => `${m} ${'v'.repeat(5000)}` }));
    const s = await host({ env, tokens: 190000 });
    s.$.session.compact = async () => ({});
    const rowsOf = handled([{ role: 'user', text: 'Task: review the work.', toolUses: [] }, ...turns([...source, ...big]),
      Object.freeze({ role: 'user', text: quoted, toolUses: [], handle: 'quote' }),
      Object.freeze({ role: 'user', text: PLAIN, toolUses: [], handle: 'plain' })]);
    if (env.OMC_JEV_COMPACT_FULL_INPUT) await s.compact(rowsOf);
    else {
      s.load(rowsOf);
      expect(await s.handlers['turn.complete'](s.$, { isAborted: false }, async () => 'ok')).toBe('ok');
    }
    const all = s.bodies.join('\n');
    expect(all, label).toContain(PLAIN);
    expect(all, label).not.toContain('leftprivatecharsXX');
  }, 20000);

  it('FULL_INPUT keeps every scoring request of a compaction within the window of Jev in bytes; the fixed lengths of the other runs overflow it', async () => {
    const big = Array.from({ length: 40 }, (_, k) => call('Read', { file_path: `/work/app/notes-${k}.txt` }, { text: (m) => `${m} ${'v'.repeat(5000)}` }));
    const requests = async (env) => {
      const s = await host({ env, tokens: 190000 });
      s.$.session.compact = async () => ({});
      const { body } = await s.compact(handled([{ role: 'user', text: 'Task: review the work.', toolUses: [] }, ...turns(big)]));
      const parsed = body.split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((b) => b.state?.results);
      const bytes = Math.max(0, ...parsed.map((b) => new TextEncoder().encode(JSON.stringify(b)).length));
      return { count: parsed.length, bytes };
    };
    const control = await requests({});
    const full = await requests({ OMC_JEV_COMPACT_FULL_INPUT: 'active' });
    expect(control.count).toBeGreaterThan(0);
    expect(full.count).toBeGreaterThan(0);
    expect(control.bytes).toBeGreaterThan(40000); // fixed lengths of 40 results overflow the window
    expect(full.bytes).toBeLessThanOrEqual(40000); // the window of Jev in bytes
  }, 20000);

  const DERIVED = 'KOVA-8815-zt';

  it('holds a message that quotes what a copy derived from the withheld result out of the pass that fills the verdicts', async () => {
      const copied = [
      { ...call('Read', { file_path: '/data/clients/today.md' }), text: () => `today: ${IDENT} ${'v'.repeat(600)}` },
      { row: Object.freeze({ role: 'assistant', text: block, toolUses: [], handle: 'blk' }) },
      { ...call('Write', { file_path: '/work/app/copy.txt', content: IDENT }), text: () => `${DERIVED} ${'p'.repeat(400)}` },
    ];
    const big = Array.from({ length: 40 }, (_, k) => call('Read', { file_path: `/work/app/notes-${k}.txt` }, { text: (m) => `${m} ${'v'.repeat(5000)}` }));
    const s = await host({ env: { OMC_JEV_COMPACT_BLOCKS: 'active', OMC_JEV_COMPACT_AT_PERCENT: '60' }, tokens: 190000 });
    const compacts = [];
    s.$.session.compact = async () => { compacts.push(true); return {}; };
    s.load(handled([{ role: 'user', text: 'Task: review the work.', toolUses: [] }, ...turns([...copied, ...big]),
      Object.freeze({ role: 'user', text: `The number I meant is ${DERIVED}. Go on from there.`, toolUses: [], handle: 'quote' }),
      Object.freeze({ role: 'user', text: PLAIN, toolUses: [], handle: 'plain' })]));
    const out = await s.handlers['turn.complete'](s.$, { isAborted: false }, async () => 'ok');
    expect(out).toBe('ok');
    expect(compacts).toHaveLength(1);
    const fill = [...s.files.entries()].filter(([p]) => p.includes('compaction-spool')).map(([, t]) => JSON.parse(t)).find((r) => r.event === 'verdicts_fill');
    expect(fill?.asked ?? 0).toBeGreaterThan(0); // a question about the block went out, with the task of the pass in its header
    const all = s.bodies.join('\n');
    expect(all).toContain(PLAIN);
    expect(all).not.toContain(DERIVED);
    expect(all).not.toContain(IDENT);
  }, 20000);

  // The conversation of both cases: the bulk result of `cat bulk-0.txt` is withheld alone, and the user messages quote it (IDENT) or not (PLAIN) and reach the task of a request.
  const quoteConversation = (text) => handled([...conversation([{ ...call('Read', { file_path: '/home/u/vault/bulk-0.txt' }), text: () => text }]).slice(0, -2),
    Object.freeze({ role: 'user', text: `The number I meant is ${IDENT}. Go on from there.`, toolUses: [], handle: 'quote' }),
    Object.freeze({ role: 'user', text: PLAIN, toolUses: [], handle: 'plain' }),
    ...tail()]);

  it('past the quotation limit no request goes out, so neither the task nor the identifier reaches Jev', async () => {
    // Beyond the limit every call is held for a copy and nothing is scored, so no request is made at all.
    const s = await host({ score: 1 });
    const run = await s.compact(quoteConversation('x'.repeat(501000)));
    expect(run.record).toMatchObject({ result: 'jev' });
    expect(s.bodies).toEqual([]);
    expect(run.body).not.toContain(IDENT);
  }, 30000);

  it('below the quotation limit the same messages send the plain part of the task and never the identifier', async () => {
    // The control of the case above: the same conversation with the bulk result under the limit does send a request, with the plain message in its task.
    const s = await host({ score: 1 });
    const run = await s.compact(quoteConversation(`${'x'.repeat(499000)} ${IDENT}`));
    expect(run.record).toMatchObject({ result: 'jev' });
    const tasks = s.bodies.map((b) => JSON.parse(b).state?.task).filter((t) => t !== undefined);
    expect(tasks.length).toBeGreaterThan(0);
    expect(s.bodies.join('\n')).toContain(PLAIN);
    expect(s.bodies.join('\n')).not.toContain(IDENT);
    expect(run.body).not.toContain(IDENT);
  }, 30000);
});

describe('the checkpoint of a Jev compaction (OMC_JEV_CHECKPOINT=active)', () => {
  const GHP = 'ghp_' + 'A'.repeat(36);
  const reads = (n) => Array.from({ length: n }, (_, k) => call('Read', { file_path: `/work/app/notes-${k}.txt` }, { text: (m) => `${m} ${'v'.repeat(5000)}` }));
  const rows = (calls) => handled([{ role: 'user', text: 'Task: review the work.', toolUses: [] }, ...turns(calls)]);
  const checkpointsOf = (s) => [...s.files.entries()].filter(([p]) => /checkpoint-jev-.*\.json$/.test(p)).map(([, t]) => t);
  const compactWith = async (env, calls, options = {}) => {
    const s = await host({ env, tokens: 190000 });
    s.$.session.compact = async () => ({});
    await s.compact(rows(calls), options);
    return s;
  };

  it('writes one jev checkpoint with the last user request, the last tool call and the five newest files', async () => {
    const s = await compactWith({ OMC_JEV_CHECKPOINT: 'active' }, reads(40));
    const written = checkpointsOf(s);
    expect(written).toHaveLength(1);
    expect(JSON.parse(written[0])).toMatchObject({
      trigger: 'jev',
      session_id: 'sess-paths',
      current_work: {
        last_user_message: 'Task: review the work.',
        last_tool_call: { tool: 'Read', where: '/work/app/notes-39.txt' },
        recent_files: ['/work/app/notes-39.txt', '/work/app/notes-38.txt', '/work/app/notes-37.txt', '/work/app/notes-36.txt', '/work/app/notes-35.txt'],
      },
    });
  }, 20000);

  it.each([[undefined], [''], ['1'], ['shadow'], ['Active']])('writes no checkpoint unless OMC_JEV_CHECKPOINT is exactly active (%s)', async (value) => {
    const s = await compactWith({ OMC_JEV_CHECKPOINT: value }, reads(40));
    expect(checkpointsOf(s)).toHaveLength(0);
  }, 20000);

  it('writes no checkpoint for a compaction of a subagent', async () => {
    const s = await compactWith({ OMC_JEV_CHECKPOINT: 'active' }, reads(40), { agentId: 'agent-1' });
    expect(checkpointsOf(s)).toHaveLength(0);
  }, 20000);

  it('masks the file paths like the request text: a token in a path and a secret path leave no secret in the checkpoint', async () => {
    const s = await compactWith({ OMC_JEV_CHECKPOINT: 'active' }, [...reads(3), call('Read', { file_path: '/home/u/.ssh/id_rsa' }), call('Read', { file_path: `/work/app/key-${GHP}.txt` })]);
    const [text] = checkpointsOf(s);
    expect(text).not.toContain('A'.repeat(36));
    expect(text).not.toContain('id_rsa');
    expect(JSON.parse(text).current_work.recent_files[0]).toMatch(/^\/work\/app\/key-/);
  }, 20000);
});

describe('a chain of calls, each copying what the call before it derived from a withheld result', () => {
  const N = 150;
  // A private result of 400000 characters, then N calls: the first copies its identifier, each later one the identifier the call before it printed.
  const chain = [
    { ...call('Read', { file_path: '/data/clients/seed.md' }), text: () => `seed: ZK-1000-q ${'v'.repeat(400000)}` },
    ...Array.from({ length: N }, (_, k) => ({ ...call('Write', { file_path: `/work/app/zk-${k}.txt`, content: `ZK-${1000 + k}-q` }), text: () => `ZK-${1001 + k}-q ${'p'.repeat(400)}` })),
  ];
  const cfg = { privatePaths: ['/data/clients'], notifications: false, blockTraces: false };

  
  it('gives up once the deadline passed, so the caller does not go on without the copies', () => {
    const messages = conversation(chain);
    expect(withheldWithCopies(messages, cfg, undefined, Date.now() - 1)).toBeUndefined();
    const found = withheldWithCopies(messages, cfg, undefined, Date.now() + 60000);
    expect(found.copyHeld.size).toBe(N);
    expect(found.texts).toHaveLength(N + 1);
  });

  it('keeps the copy hold an earlier compaction gave a call still awaiting its result, and no other hold as one', () => {
    const messages = [{ role: 'assistant', text: '', toolUses: [{ tool_use_id: 'pending-1', name: 'Bash', input: { command: 'echo done' } },
      { tool_use_id: 'pending-2', name: 'Bash', input: { command: 'echo other' } }] }];
    const held = new Map([['pending-1', 'a copy of a withheld result'], ['pending-2', '/data/clients']]);
    const found = withheldWithCopies(messages, cfg, { secret: new Map(), held, moves: new Map() }, Date.now() + 60000);
    expect([...found.copyHeld]).toEqual(['pending-1']);
  });
});

describe('a copy of a withheld result past the quotation limit', () => {
  const cfg = { privatePaths: ['/home/u/vault'], notifications: false, blockTraces: false };
  // A distinctive line of 40 characters, which the Write copies whole: the withheld results hold it, and the copy is held for it.
  const LINE = 'line-QX7-0c9e3b1a7f2d4e6b8a0c1d3e5f7a9b2c4d6e8f';
  const writeId = (messages) => messages.flatMap((m) => m.toolUses || []).find((u) => u.tool === 'Write').tool_use_id;

  it.each([
    // QUOTE_MAX_CHARS of hooks/jev-compaction.mjs, which the module does not export: the withheld text is exactly the length given.
    ['past the limit', 501000],
    ['at the limit', 500000],
    ['just below the limit', 499999],
  ])('holds a Write that copies a private Read, %s', (_label, length) => {
    const messages = conversation([
      { ...call('Read', { file_path: '/home/u/vault/bulk-0.txt' }), text: () => `${'x'.repeat(length - LINE.length - 1)}\n${LINE}` },
      call('Write', { file_path: '/work/app/copy.txt', content: LINE }),
    ]);
    const found = withheldWithCopies(messages, cfg, undefined, Date.now() + 60000);
    expect(found.copyHeld.has(writeId(messages))).toBe(true);
  });

  it('holds a Write that copies a line of Bash output past the limit', () => {
    // Shell output is withheld whole while a private path is set: three results of 200000 characters pass the limit.
    const messages = conversation([
      { ...bash('make report'), text: () => `${'b'.repeat(200000)}\n${LINE}` },
      { ...bash('make logs'), text: () => 'l'.repeat(200000) },
      { ...bash('make tests'), text: () => 't'.repeat(200000) },
      call('Write', { file_path: '/work/app/copy.txt', content: LINE }),
    ]);
    const found = withheldWithCopies(messages, cfg, undefined, Date.now() + 60000);
    expect(found.copyHeld.has(writeId(messages))).toBe(true);
  });
});

describe('a pasted tag that quotes a withheld result', () => {
  const IDENT = 'ZIRKA-4471-qm';
  const PASTES = { OMC_JEV_COMPACT_PASTES: 'active', OMC_JEV_COMPACT_PASTE_MIN_CHARS: '400', OMC_JEV_COMPACT_PASTE_YES: '0.7' };
  const quoted = `Report of the client: ${IDENT} stands for the account of March.\n${'w'.repeat(2400)} summary ${'w'.repeat(2600)}`;
  const clean = `Notes of the meeting.\n${'c'.repeat(2400)} agenda ${'c'.repeat(2600)}`;
  const calls = [{ ...call('Read', { file_path: '/home/u/vault/today.md' }), text: () => `today: ${IDENT} ${'v'.repeat(600)}` }, call('Grep', { pattern: 'r', path: '/work/app/a.txt' })];
  // The rows of the conversation with a message of the user that holds one tag in the middle of the calls: neither the first nor the newest message of the user, and outside the last six messages.
  const rows = (tag) => handled([...conversation(calls).slice(0, 7), Object.freeze({ role: 'user', text: `Please read it yourself.\n\n<pasted_content id="7">${tag}</pasted_content>`, toolUses: [], handle: 'pasted' }), ...conversation(calls).slice(7)]);
  // Jev answers the question about the paste with the probability that none of it is the user's own writing.
  const asksAboutPastes = async (session, noul = 0.95) => {
    const inner = session.$.http.fetch;
    session.$.http.fetch = async (url, init) => {
      const r = await inner(url, init);
      if (JSON.parse(init.body).questions?.pasted) {
        const a = JSON.parse(r.text);
        a.answers.pasted = { type: 'noul', noul };
        return { ...r, text: JSON.stringify(a) };
      }
      return r;
    };
  };

  it('goes to no request and no file', async () => {
    const s = await host({ score: 1, env: PASTES });
    await asksAboutPastes(s);
    const run = await s.compact(rows(quoted));
    expect(run.record).toMatchObject({ result: 'jev' });
    // The tag was not asked about and moved nowhere: the row stays whole in the conversation.
    const allText = (out) => (out?.messages ?? []).map((m) => m.text ?? '').join('\n');
    expect(allText(run.out)).toContain('Please read it yourself.');
    expect(run.record.pastes).toMatchObject({ secret: 1, asked: 0 });
    expect(run.body).not.toContain(IDENT);
    expect(run.written).not.toContain(IDENT);
  });

  it('a tag that quotes nothing is asked about as before', async () => {
    const s = await host({ score: 1, env: PASTES });
    await asksAboutPastes(s);
    const run = await s.compact(rows(clean));
    expect(run.record).toMatchObject({ result: 'jev' });
    expect(run.record.pastes).toMatchObject({ secret: 0, asked: 1, yes: 1, moved: 1 });
    expect(run.written).toContain('agenda'); // the file holds the tag
    // The trace keeps the first 200 and the last 300 characters only, so the middle of the tag is gone from the conversation.
    const allText = (out) => (out?.messages ?? []).map((m) => m.text ?? '').join('\n');
    expect(allText(run.out)).not.toContain('agenda');
  });
});

describe('a call that copies a withheld result and still awaits its result', () => {
  it('stays held when its result arrives after the compaction that traced the source', async () => {
    const IDENT = 'ZIRKA-4471-qm';
    const session = await host({ env: { OMC_JEV_COMPACT_ARCHIVE: 'active' } });
    const fillers = Array.from({ length: 8 }, (_, k) => call('Read', { file_path: `/work/app/filler-${k}.txt` }));
    const source = { ...call('Read', { file_path: '/data/clients/today.md' }), text: () => `today: ${IDENT} ${'v'.repeat(6000)}` };
    const write = { tool_use_id: 'tw', tool: 'Write', input: { file_path: '/work/app/copy.md', content: `today: ${IDENT}` } };
    const rows = handled([{ role: 'user', text: 'Task: review the work.', toolUses: [] }, ...turns([source, ...fillers]), ...tail(), { role: 'assistant', text: 'Writing.', toolUses: [write] }]);
    const one = await session.compact(rows);
    expect(one.record).toMatchObject({ result: 'jev' });
    expect(JSON.stringify(one.out.messages)).toContain('/data/clients/today.md) - result of 6021 chars removed');
    const answer = { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 'tw', text: `File written ${'w'.repeat(600)}`, isError: false }] };
    const later = Array.from({ length: 8 }, (_, k) => call('Read', { file_path: `/work/app/later-${k}.txt` }));
    const two = await session.compact(handled([...one.out.messages, answer, ...turns(later, 100), ...tail()]));
    expect(two.record).toMatchObject({ result: 'jev' });
    expect(two.body).not.toContain(IDENT);
    expect(two.written).not.toContain(IDENT);
  });
});

describe('a call that copies a withheld result through a call held for another reason, and across a summary of the host', () => {
  const IDENT = 'ZIRKA-4471-qm';

  it('keeps holding a call the summary leaves open when its result arrives later', async () => {
    const session = await host();
    const source = { ...call('Read', { file_path: '/data/clients/today.md' }), text: () => `today: ${IDENT} ${'v'.repeat(600)}` };
    const write = { tool_use_id: 'tw', tool: 'Write', input: { file_path: '/work/app/copy.md', content: `today: ${IDENT}` } };
    const open = { role: 'assistant', text: 'Writing.', toolUses: [write] };
    const one = await session.compact(handled([{ role: 'user', text: 'Task.', toolUses: [] }, ...turns([source], 50), ...tail(), open]));
    expect(one.record).toMatchObject({ result: 'fallback' });
    // The summary of the host kept the open call; its result arrives after it, with the source gone.
    const answer = { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 'tw', text: `File written ${'w'.repeat(600)}`, isError: false }] };
    const later = Array.from({ length: 8 }, (_, k) => call('Read', { file_path: `/work/app/later-${k}.txt` }));
    const two = await session.compact(handled([{ role: 'user', text: 'Summary of the work so far.', toolUses: [] }, open, answer, ...turns(later, 100), ...tail()]));
    expect(two.record).toMatchObject({ result: 'jev' });
    expect(two.body).not.toContain(IDENT);
    expect(two.written).not.toContain(IDENT);
  });
});

describe('results of shell calls while private paths are configured', () => {
  const SHELLS = [
    ['Bash', (command) => bash(command)],
    ['PowerShell', (command) => call('PowerShell', { command })],
    ['Monitor', (command) => call('Monitor', { command })],
  ];

  it.each(SHELLS)('sends no result of a %s call, whatever its command', async (_name, shell) => {
    const calls = [shell('ls'), shell('npm test'), shell('echo hello'), call('Read', { file_path: '/work/app/a.txt' })];
    const run = await expectHeld(calls, [0, 1, 2]);
    expect(run.record).toMatchObject({ secret_skipped: 3 });
  });

  it.each([
    ['a sourced script', 'source ./env.sh && cat list.csv'],
    ['a glob with a class', 'cd /data/[[:alpha:]]lients && cat a'],
    ['a variable with ..', 'x=../../data/clients; cat $x/a'],
    ['an alias', 'alias c=cat; c list.csv'],
    ['CDPATH', 'CDPATH=/data cd clients && cat a'],
  ])('sends no result of a command with %s', async (_label, command) => {
    await expectHeld([bash(command)], [0]);
  });

  it('sends the results of Read, Grep and Glob calls on public absolute paths', async () => {
    await expectHeld([call('Read', { file_path: '/work/app/a.txt' }), call('Grep', { pattern: 'x', path: '/work/app' }), call('Glob', { pattern: '/work/app/*.md' })], []);
  });

  it('sends a result the shell has no part in even after a shell call, when its path is absolute', async () => {
    await expectHeld([bash('cd /work/app'), call('Read', { file_path: '/work/app/a.txt' })], [0]);
  });

  it('says in the trace why the result was withheld and what to do instead', async () => {
    const session = await host({ ...TRACING });
    const run = await session.compact(conversation([bash('ls'), call('Read', { file_path: '/work/app/a.txt' })]));
    expect(run.record).toMatchObject({ result: 'jev' });
    const line = lineWith(run, 'Bash(ls)');
    expect(line).toMatch(/^\[compacted\] Bash\(ls\) - result of \d+ chars removed: withheld, results of shell calls are not sent while private paths are configured; read files with the Read tool so that the private path check applies, or remove the private path setting$/);
  });

  it('holds a relative path after a shell call, and says that the shell may have changed the directory', async () => {
    const session = await host({ ...TRACING });
    const run = await session.compact(conversation([bash('ls'), call('Read', { file_path: 'list.csv' })]));
    const line = lineWith(run, 'Read(list.csv)');
    expect(line).toContain('a shell call before it may have changed the directory');
    expect(line).toContain('give full paths');
    expect(run.body).not.toContain(mark(1));
  });

  it('keeps a relative path without a shell call before it in the directory of the session', async () => {
    await expectHeld([call('Read', { file_path: 'list.csv' }), call('Read', { file_path: 'notes/a.md' })], [], { cwd: '/work/app' });
    await expectHeld([call('Read', { file_path: 'list.csv' })], [0], { cwd: '/data/clients' });
  });

  it('holds an agent call after a shell call, as it may run in another directory', async () => {
    await expectHeld([bash('ls'), call('Agent', { description: 'x', prompt: 'count the lines' })], [0, 1]);
    await expectHeld([call('Agent', { description: 'x', prompt: 'count the lines' })], []);
  });

  it('remembers a shell call of an earlier compaction through its trace', async () => {
    const session = await host({ ...TRACING });
    const one = await session.compact(conversation([bash('ls')]));
    expect(lineWith(one, 'Bash(ls)')).toContain('results of shell calls are not sent');
    const calls = [call('Read', { file_path: 'list.csv' })];
    const two = await session.compact(followed(one, calls, 100));
    expectSent(two, calls, 100, [0]);
  });

  it('reads a shell call from its trace alone, as a host that starts with the transcript of an earlier session has it', async () => {
    const trace = { row: { role: 'assistant', text: '[compacted] Bash(ls) - result of 600 chars removed', toolUses: [] } };
    const calls = [trace, call('Read', { file_path: 'list.csv' })];
    const run = await compact(calls);
    expect(run.record).toMatchObject({ result: 'jev' });
    expect(run.body).not.toContain(mark(1));
    expect((await compact([call('Read', { file_path: 'list.csv' })])).body).toContain(mark(0));
  });

  it('keeps in mind that a shell call stood in the loop when the next compaction no longer holds it or its trace', async () => {
    const session = await host({ ...TRACING });
    await session.compact(conversation([bash('ls')]));
    const calls = [call('Read', { file_path: 'list.csv' })];
    const two = await session.compact(conversation(calls));
    expectSent(two, calls, 0, [0]);
  });

  it('holds the same calls with a typed shell command in a message of the user as with a call', async () => {
    const calls = [typedByUser('<bash-input>cd /data/clients</bash-input>'), call('Read', { file_path: 'list.csv' })];
    const run = await compact(calls);
    expect(run.body).not.toContain(mark(1));
  });

  it('changes nothing without private paths: shell results are sent and relative paths stay as before', async () => {
    const calls = [bash('ls'), call('PowerShell', { command: 'dir' }), call('Read', { file_path: 'list.csv' }), call('Agent', { description: 'x', prompt: 'y' })];
    const run = await expectHeld(calls, [], { env: { OMC_JEV_COMPACT_PRIVATE_PATHS: undefined } });
    expect(run.record).toMatchObject({ secret_skipped: 0, secret_held: 0 });
    expect(run.cwdRead).not.toHaveBeenCalled();
  });
});

describe('the directory a call ran in while private paths are configured', () => {
  const agent = call('Agent', { description: 'x', prompt: 'summarize these notes' });
  const relative = call('Read', { file_path: 'list.csv' });
  const searches = [call('Grep', { pattern: 'key' }), call('Glob', { pattern: '*.csv' }), call('LS', {})];

  it('reads a call before any shell call from the directory the session started in', async () => {
    await expectHeld([agent, relative, ...searches], [], { cwd: '/work/app', start: '/work/app' });
    await expectHeld([agent, relative, ...searches], [0, 1, 2, 3, 4], { cwd: '/data/clients', start: '/data/clients' });
  });

  it('holds a call of a session that started in a private directory and runs in a public one now', async () => {
    await expectHeld([agent, relative, ...searches], [0, 1, 2, 3, 4], { cwd: '/work/app', start: '/data/clients' });
  });

  it('holds a call when the host reports no start, or no directory', async () => {
    await expectHeld([agent, relative, ...searches], [0, 1, 2, 3, 4], { start: null });
    await expectHeld([agent, relative, ...searches], [0, 1, 2, 3, 4], { cwd: null });
  });

  it('still reads a path from a root as it stands, whatever the directory is', async () => {
    await expectHeld([call('Read', { file_path: '/work/app/a.txt' }), call('Read', { file_path: '/data/clients/a.txt' })], [1], { start: null });
  });

  it.each([
    ['a worktree entered', call('EnterWorktree', { name: 'w' }), [2]],
    ['a worktree left', call('ExitWorktree', {}), [2]],
    ['a shell call', bash('cd /work/app'), [1, 2]],
  ])('judges a call before %s by the start directory and holds one after it', async (_label, mover, held) => {
    await expectHeld([relative, mover, agent], held);
  });

  it('holds a call when a command typed with ! stands in the transcript', async () => {
    const run = await compact([typedByUser('<bash-input>cd /work/app</bash-input>'), relative]);
    expect(run.body).not.toContain(mark(1));
  });

  it('says in the trace that the directory is not known, and what to do', async () => {
    const session = await host({ ...TRACING, start: '/data/clients' });
    const run = await session.compact(conversation([relative]));
    expect(lineWith(run, 'Read(list.csv)')).toMatch(/withheld, the directory the session runs in is not known to be public; give full paths.*or remove the private path setting$/);
  });
});

describe('the reason a trace gives for a withheld result', () => {
  it('is none without private paths, as before', async () => {
    const session = await host({ ...TRACING, env: { ...TRACING.env, OMC_JEV_COMPACT_PRIVATE_PATHS: undefined } });
    const run = await session.compact(conversation([call('Read', { file_path: '/home/u/.ssh/id_rsa' })]));
    expect(lineWith(run, 'Read(/home/u/.ssh/id_rsa)')).toMatch(/chars removed$/);
  });

  it('names a private path for a call that names one, and the prompt for an agent that does', async () => {
    const session = await host({ ...TRACING });
    const run = await session.compact(conversation([call('Read', { file_path: '/data/clients/a.md' }), call('Agent', { description: 'x', prompt: 'read /data/clients/a.md' })]));
    expect(lineWith(run, 'Read(/data/clients/a.md)')).toMatch(/withheld, the call names a private path; read only public files/);
    expect(lineWith(run, 'Agent(')).toMatch(/withheld, the prompt names a private path/);
  });

  it('names the directory for an agent and a search that run in a private directory', async () => {
    const session = await host({ ...TRACING, cwd: '/data/clients' });
    const run = await session.compact(conversation([call('Grep', { pattern: 'key' })]));
    expect(lineWith(run, 'Grep(')).toMatch(/withheld, the call runs in or lists a private directory; give full public paths$/);
  });
});
