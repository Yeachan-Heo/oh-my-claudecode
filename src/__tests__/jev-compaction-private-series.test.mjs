/* global setTimeout, clearTimeout */
/**
 * Tests for hooks/jev-compaction.mjs where two changes meet: the mark of a change of directory (OMC_JEV_COMPACT_PRIVATE_PATHS; `[dir ...]` at the end of the trace of a shell
 * call, which the next compaction reads the directory of the shell from) and the stages that merge or lower traces (OMC_JEV_COMPACT_BLOCKS: a series of traces, and the second
 * round of the token cascade, OMC_JEV_COMPACT_TARGET_PERCENT; OMC_JEV_COMPACT_ARCHIVE: neighbouring traces of one identical call); and the candidate search of the own
 * threshold's estimate with a list of private paths and the block traces both on. Each case runs the module through register(on) in the active mode and reads the whole body of
 * every request to Jev; no network, files are a map in memory.
 */

import { describe, expect, it } from 'vitest';

import { mergeTraceEntries, register, seriesRuns } from '../../hooks/jev-compaction.mjs';

const ENV = { OMC_JEV: 'compaction:active', TYPESAFE_API_KEY: 'test-key', HOME: '/home/u', OMC_JEV_COMPACT_PRIVATE_PATHS: '/data/clients' };
// Score 0 and a low target: the public results before the tail give way to traces.
const TRACING = { OMC_JEV_COMPACT_TARGET: '0.1' };
const MARKED = / \[dir [a-z0-9]+\]$/;
const marked = (line) => `${line} [dir 7f3a9c1e5b2d]`;

const trace = (n) => `[compacted] Read(file-${n}.txt) - result of ${1000 + n} chars removed`;
const texts = (runs) => runs.map((r) => r.text);
const entry = (id, line) => ({ kind: 'trace', id, tool: 'Read', target: 'a.txt', key: 'k', msg: 1, line, resultChars: 100, isError: false, note: false, textOnly: true, path: undefined });

describe('a trace that ends in the mark of a change of directory', () => {
  it('is no member of a series and ends the one beside it', () => {
    expect(texts(seriesRuns([trace(1), trace(2), marked(trace(3)), trace(4), trace(5)].join('\n')))).toEqual([[trace(1), trace(2)].join('\n'), [trace(4), trace(5)].join('\n')]);
    expect(texts(seriesRuns([marked(trace(1)), trace(2), trace(3)].join('\n')))).toEqual([[trace(2), trace(3)].join('\n')]);
    expect(texts(seriesRuns([trace(1), marked(trace(2)), trace(3)].join('\n')))).toEqual([]);
  });

  it('counts as marked with the path of its file in the archive after it, and in a direct reply', () => {
    const path = '; full call and result: /home/u/.omc/state/jev/compaction-archive/s/a1.txt';
    expect(texts(seriesRuns([trace(1), marked(trace(2)) + path, trace(3)].join('\n')))).toEqual([]);
    expect(texts(seriesRuns([trace(1), trace(2) + path, trace(3)].join('\n')))).toEqual([[trace(1), trace(2) + path, trace(3)].join('\n')]);
    expect(texts(seriesRuns([trace(1), marked(trace(2)), trace(3)].join('\n'), true))).toEqual([]);
  });

  it('is told by its end only: the same words quoted in the input of the call do not keep a trace in a series', () => {
    const quoted = '[compacted] Bash(echo " [dir 7f3a9c1e5b2d]") - result of 12 chars removed';
    expect(texts(seriesRuns([trace(1), quoted, trace(2)].join('\n')))).toEqual([[trace(1), quoted, trace(2)].join('\n')]);
  });

  it('does not merge with the traces of identical calls', () => {
    const both = mergeTraceEntries([entry('t1', marked(trace(1))), entry('t2', marked(trace(1)))]);
    expect(both.map((e) => e.id)).toEqual(['t1', 't2']);
    expect(mergeTraceEntries([entry('t1', trace(1)), entry('t2', marked(trace(1))), entry('t3', trace(1))]).some((e) => e.merged)).toBe(false);
    expect(mergeTraceEntries([entry('t1', trace(1)), entry('t2', marked(trace(1))), entry('t3', marked(trace(1))), entry('t4', trace(1))]).some((e) => e.merged)).toBe(false);
  });

  it('leaves the rest as it was: traces without the mark merge, also beside a marked one', () => {
    expect(texts(seriesRuns([trace(1), trace(2), trace(3)].join('\n')))).toEqual([[trace(1), trace(2), trace(3)].join('\n')]);
    const out = mergeTraceEntries([entry('t1', trace(1)), entry('t2', trace(1)), entry('t3', marked(trace(1))), entry('t4', trace(1)), entry('t5', trace(1)), entry('t6', trace(1))]);
    expect(out.filter((e) => e.merged).map((e) => e.ids)).toEqual([['t1', 't2'], ['t4', 't5', 't6']]);
    expect(out.find((e) => e.id === 't3').line).toBe(marked(trace(1)));
  });
});

const bash = (command) => ['Bash', { command }];
const handled = (rows) => rows.map((x, k) => Object.freeze({ ...x, handle: x.handle ?? `h${k}` }));
const TASK = { role: 'user', text: 'Task: review the work.', toolUses: [] };
const tail = () => [{ role: 'user', text: 'Go on.', toolUses: [] }, { role: 'assistant', text: 'Done.', toolUses: [] }];

// An assistant row with the given calls, each `[id, tool, input]`, and the row of their results (the result of a call ends with <ID>-END and `size` characters).
const ask = (calls) => ({ role: 'assistant', text: 'Step.', toolUses: calls.map(([id, tool, input]) => ({ tool_use_id: id, tool, input })) });
const answer = (calls, size) => ({ role: 'user', text: '', toolUses: [], toolResults: calls.map(([id]) => ({ tool_use_id: id, text: `${id.toUpperCase()}-END ${'v'.repeat(size)}`, isError: false })) });
const turn = (calls, size = 600) => [ask(calls), answer(calls, size)];
// `n` steps that read a public file by a relative name, the ids from `from`.
const steps = (n, from, size = 600) => Array.from({ length: n }, (_, k) => turn([[`t${from + k}`, ...bash(`cat notes-${from + k}.txt`)]], size)).flat();

const apiForm = (messages) => messages.map((m) => ({
  role: m.role,
  content: m.role === 'assistant'
    ? [{ type: 'text', text: m.text }, ...m.toolUses.map((u) => ({ type: 'tool_use', id: u.tool_use_id, name: u.tool, input: u.input }))]
    : [...(m.toolResults || []).map((r) => ({ type: 'tool_result', tool_use_id: r.tool_use_id, content: r.text })), ...(m.text ? [{ type: 'text', text: m.text }] : [])],
}));

// One process of the host: register(on) once, then any number of compactions, each of the messages it is given. `start` is the directory the host reports with
// session.start before the first one. The answers of Jev: the score set with setScore for a result, 3 for a block of text, 0 for a series of traces; `answer`
// (state, question, item) gives the score of every question instead.
async function host({ env = {}, start = [], tokens = 190000, answer } = {}) {
  const e = { ...ENV, ...env };
  const state = { score: 0 };
  const files = new Map();
  const bodies = [];
  let messages = [];
  const $ = {
    env: { get: async (n) => e[n] },
    settings: { read: async () => undefined },
    fs: { read: async (p) => { if (!files.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return files.get(p); }, exists: async (p) => files.has(p), stat: async () => ({ kind: 'file', size: 1, mtimeMs: Date.now(), isLink: false }), write: async (p, t) => { files.set(p, t); }, list: async () => [] },
    http: {
      fetch: async (url, init) => {
        bodies.push(init.body);
        const b = JSON.parse(init.body);
        const answers = Object.fromEntries(Object.keys(b.questions).map((q) => {
          const item = b.state.items?.[q];
          return [q, { type: 'score', score: answer ? answer(b.state, q, item) : item ? (item.kind === 'trace_series' ? 0 : state.score) : b.state.blocks ? 3 : 0.6, confidence: 0.9 }];
        }));
        return { ok: true, status: 200, headers: {}, text: JSON.stringify({ answers }) };
      },
    },
    clock: { after: (ms, fn) => { const t = setTimeout(fn, ms); return { cancel: () => clearTimeout(t) }; }, sleep: async () => { throw new Error('sleep'); } },
    session: { id: async () => 'sess-paths', usage: async () => ({ context: { tokens, window: 200000 } }), messages: async (o) => (o?.as === 'api' ? apiForm(messages) : messages), compact: async () => ({}), cwd: async () => '/work/app' },
    ui: { log: () => {}, toast: () => {} },
  };
  const handlers = {};
  register((event, hook) => { handlers[event] = hook; });
  for (const dir of [start].flat()) await handlers['session.start']($, Object.freeze({ cwd: dir, surface: 'terminal', isInteractive: true }), async (event) => ({ cwd: event.cwd, passedOn: true }));
  const compact = async (rows) => {
    messages = rows;
    const from = bodies.length;
    const seen = new Set(files.keys());
    const out = await handlers['session.compact']($, Object.freeze({ trigger: 'manual', messages }), async () => ({ messages: [] }));
    const record = [...files.entries()].filter(([p]) => !seen.has(p) && p.includes('compaction-spool')).map(([, t]) => JSON.parse(t)).find((r) => r.event === 'compact');
    return { out, record, body: bodies.slice(from).join('\n'), written: [...files.entries()].filter(([p]) => !seen.has(p)).map(([, t]) => t).join('\n') };
  };
  return {
    $, handlers, compact, bodies, files,
    load: (rows) => { messages = rows; },
    setEnv: (patch) => { for (const [k, v] of Object.entries(patch)) { if (v === undefined) delete e[k]; else e[k] = v; } },
    setScore: (score) => { state.score = score; },
  };
}

// The conversation after a compaction: the rows it installed (without the old tail), `n` steps and a new tail.
const followed = (run, from, n = 8, size = 600) => handled([...run.out.messages.slice(0, -2), ...steps(n, from, size), ...tail()]);
// The lines of the traces the compaction installed that name `part`.
const traceLines = (run, part) => run.out.messages.flatMap((m) => (m.role === 'assistant' ? m.text.split('\n') : [])).filter((l) => l.startsWith('[compacted] ') && l.includes(part));
// The results of the six steps before the tail went to Jev (the last KEEP_LAST messages are never asked about).
const expectSent = (run, from) => {
  for (let k = 0; k < 6; k++) expect(run.body, `step ${from + k}`).toContain(`T${from + k}-END`);
};

describe('the mark in the conversation a compaction installs', () => {
  const leaving = 'cd /work/app && npm test';
  // A shell call that leaves a private directory gives the row it stands in its trace with the mark. Behind it, in the same row, stand the traces of other calls: a series,
  // which the second round of the token cascade merges.
  const beside = [['p0', ...bash(leaving)], ...['build.log', 'notes.log', 'a.txt', 'b.txt', 'c.txt'].map((name, k) => [`p${k + 1}`, ...bash(`cat ${name}`)])];
  const first = () => handled([TASK, ...turn([['t0', ...bash('cd /data/clients && ls')]]), ...turn(beside), ...steps(8, 1), ...tail()]);

  it('stays in a line of its own when the series of traces beside it merges, and the compaction after it reads the calls from the directory the mark names', async () => {
    const session = await host({ env: { ...TRACING, OMC_JEV_COMPACT_ARCHIVE: 'active' }, start: '/work/app' });
    const one = await session.compact(first());
    expect(one.record).toMatchObject({ result: 'jev' });
    const kept = traceLines(one, leaving);
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatch(/^\[compacted\] Bash\(cd \/work\/app && npm test\) - result of \d+ chars removed \[dir [a-z0-9]+\](; full call and result: .*)?$/);
    expect(traceLines(one, 'cd /data/clients && ls')[0]).toMatch(MARKED);

    session.setEnv({ OMC_JEV_COMPACT_TARGET: undefined, OMC_JEV_COMPACT_TARGET_PERCENT: '60', OMC_JEV_COMPACT_BLOCKS: 'active' });
    session.setScore(3);
    const two = await session.compact(followed(one, 100, 40, 5000));
    expect(two.record).toMatchObject({ result: 'jev', series: { series: 1, traces: 5, installed: true } });
    expect(traceLines(two, leaving)).toEqual(kept);
    expect(traceLines(two, 'traces merged: 5 calls')).toHaveLength(1);
    expect(traceLines(two, 'cat build.log')).toHaveLength(0);

    // Without the mark the walk of the next compaction reads the shell as still in the private directory the first trace leads into: the steps after the row would be held.
    session.setEnv({ OMC_JEV_COMPACT_TARGET: '0.1', OMC_JEV_COMPACT_TARGET_PERCENT: undefined });
    session.setScore(0);
    const three = await session.compact(followed(two, 200));
    expect(three.record).toMatchObject({ result: 'jev', secret_held: 0 });
    expectSent(three, 200);
  }, 20000);

  it('does not merge with the trace of an identical call, while identical calls without the mark still merge', async () => {
    const session = await host({ env: { ...TRACING, OMC_JEV_COMPACT_ARCHIVE: 'active' }, start: '/work/app' });
    const rows = [TASK, ...turn([['t0', ...bash('cd /data/clients && ls')]]), ...turn([['p0', ...bash(leaving)], ['p1', ...bash(leaving)]]), ...turn([['q0', ...bash('cat build.log')], ['q1', ...bash('cat build.log')]]), ...steps(8, 1), ...tail()];
    const one = await session.compact(handled(rows));
    expect(one.record).toMatchObject({ result: 'jev', merged_traces: 1 });
    const kept = traceLines(one, leaving);
    expect(kept).toHaveLength(2);
    for (const line of kept) expect(line).toMatch(/^\[compacted\] Bash\(cd \/work\/app && npm test\) - result of \d+ chars removed \[dir [a-z0-9]+\]/);
    expect(new Set(kept).size).toBe(2);
    expect(traceLines(one, 'cat build.log')).toEqual([expect.stringMatching(/^\[compacted\] Bash\(cat build\.log\) x2 - results of \d+ chars removed/)]);

    const two = await session.compact(followed(one, 100));
    expect(two.record).toMatchObject({ result: 'jev', secret_held: 0 });
    expectSent(two, 100);
  }, 20000);
});

describe('the second round of the token cascade and the mark', () => {
  const leaving = 'cd /work/app && npm test';
  // A step of the work done in the public directory: a note of 3500 characters and the read of a public file by a relative name.
  const step = (id) => [
    { role: 'assistant', text: `Note ${id}. ${'r'.repeat(3500)}`, toolUses: [{ tool_use_id: id, tool: 'Bash', input: { command: `cat notes-${id}.txt` } }] },
    { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: id, text: `${id.toUpperCase()}-END ${'v'.repeat(600)}`, isError: false }] },
  ];
  // The shell starts in the public directory, the first call leads into the private one, and the call that leaves it stands before the work done there.
  const first = () => handled([TASK, ...turn([['t0', ...bash('cd /data/clients && ls')]]), ...turn([[`p0`, ...bash(leaving)]]), ...Array.from({ length: 60 }, (_, k) => step(`w${k}`)).flat(), ...tail()]);
  // After that compaction: thirty new calls in the public directory, before a new tail.
  const later = (run) => handled([...run.out.messages.slice(0, -2), ...Array.from({ length: 30 }, (_, k) => turn([[`n${k}`, ...bash(`cat build-${k}.log`)]], 5000)).flat(), ...tail()]);
  // The answers of Jev: the top level for a block of text, 0 for the call that leaves the private directory, 0.4 for every other result.
  const rating = (state, _question, item) => (state.blocks ? 3 : String(item?.input ?? '').includes(leaving) ? 0 : 0.4);

  it('keeps the trace with the mark when the second round reaches its target, so the next compaction sends the results of the public directory', async () => {
    const session = await host({ env: { OMC_JEV_COMPACT_TARGET: undefined, OMC_JEV_COMPACT_TARGET_PERCENT: '60', OMC_JEV_COMPACT_BLOCKS: 'active' }, start: '/work/app', tokens: 170000, answer: rating });
    const one = await session.compact(first());
    expect(one.record).toMatchObject({ result: 'jev', cascade_pass: 'F2', f2: { reason: 'goal_reached' } });
    expect(traceLines(one, leaving)).toEqual([expect.stringMatching(/^\[compacted\] Bash\(cd \/work\/app && npm test\) - result of \d+ chars removed \[dir [a-z0-9]+\]$/)]);
    // Without the mark the next compaction reads the shell as still in the private directory the first call leads into, and holds every result after it.
    session.setEnv({ OMC_JEV_COMPACT_TARGET: '0.1', OMC_JEV_COMPACT_TARGET_PERCENT: undefined, OMC_JEV_COMPACT_BLOCKS: undefined });
    session.setScore(0);
    const two = await session.compact(later(one));
    expect(two.record).toMatchObject({ result: 'jev', secret_skipped: 0, secret_held: 0 });
    // The results of the two calls before the new tail are no candidates.
    for (let k = 0; k < 28; k++) expect(two.body, `call n${k}`).toContain(`N${k}-END`);
  }, 20000);

  it('keeps it as before when the second round is not needed', async () => {
    const session = await host({ env: { OMC_JEV_COMPACT_TARGET: undefined, OMC_JEV_COMPACT_TARGET_PERCENT: '60', OMC_JEV_COMPACT_BLOCKS: 'active' }, start: '/work/app', tokens: 100000, answer: rating });
    const one = await session.compact(first());
    expect(traceLines(one, leaving)).toEqual([expect.stringMatching(/^\[compacted\] Bash\(cd \/work\/app && npm test\) - result of \d+ chars removed \[dir [a-z0-9]+\]$/)]);
  }, 20000);
});

describe('a block of text that quotes a result a private path withholds', () => {
  // A file of the private directory: a listing with identifiers and a sentence of an offer; its last line has the hash of another run of 32 characters (see below).
  const file = ['id,name,city,contact', 'ZIRKA-4471-qm,"Zirka Sp. z o.o.",Warszawa,biuro@zirka.example', '', 'The offer covers the delivery of forty pallets to the warehouse in Warszawa by the end of March and the insurance of the goods on the way.', '.r,uh,fesfa.lxmmqxbxcwu,iijojdqy'].join('\n');
  const call = (id, command) => ({ role: 'assistant', text: 'Step.', toolUses: [{ tool_use_id: id, tool: 'Bash', input: { command } }] });
  const result = (id, text) => ({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: id, text, isError: false }] });
  const reply = (text) => ({ role: 'assistant', text, toolUses: [] });
  // The shell enters the private directory, a call there reads the file, the assistant answers, and the shell leaves the directory again.
  const quoting = (text) => handled([TASK, call('t0', 'cd /data/clients && ls'), result('t0', 'T0-END vvv'), call('t1', 'cat list.csv'), result('t1', file), reply(text), call('t2', 'cd /work/app && npm test'), result('t2', 'T2-END vvv'), ...steps(8, 10, 3000), ...tail()]);
  // The answer stays in the conversation word for word, and its quoted words reach neither Jev nor a file.
  const expectHeld = (run, quoted) => {
    expect(run.record.blocks.verdicts).toMatchObject({ eligible: 1, secret: 1, asked: 0 });
    expect(run.body).not.toContain(quoted);
    expect(run.written).not.toContain(quoted);
    expect(run.out.messages.some((m) => m.role === 'assistant' && m.text.includes(quoted))).toBe(true);
  };
  const expectAsked = (run, quoted) => {
    expect(run.record.blocks.verdicts).toMatchObject({ eligible: 1, secret: 0, asked: 1 });
    expect(run.body).toContain(quoted);
  };

  // The start of the sentence of the offer, `n` characters long: a run of letters alone.
  const words = (n) => file.slice(file.indexOf('The offer'), file.indexOf('The offer') + n);

  it.each([
    ['an identifier of a row', `Notes. The first row of the client list is ZIRKA-4471-qm, the rest is as before. ${'q'.repeat(2500)}`, 'ZIRKA-4471-qm'],
    ['a run of its words', `Notes from the file: The offer covers the delivery of forty pallets to the warehouse in Warszawa, and nothing else changed since then. ${'q'.repeat(2500)}`, 'The offer covers the delivery of forty pallets to the warehouse in Warszawa'],
    ['a run of exactly 32 of its letters', `Notes from the file: ${words(32)}, and nothing else changed since then. ${'q'.repeat(2500)}`, words(32)],
    ['a run of exactly 8 of its characters with a digit', `Notes. The identifier ends in 4471-qm, as the file writes it. ${'q'.repeat(2500)}`, '4471-qm,'],
  ])('is neither asked about nor moved to a file when it quotes %s, whatever Jev would say', async (_label, text, quoted) => {
    for (const level of [0, 3]) {
      const session = await host({ env: { OMC_JEV_COMPACT_BLOCKS: 'active' }, start: '/work/app', answer: (state) => (state.blocks ? level : 0.6) });
      expectHeld(await session.compact(quoting(text)), quoted);
    }
  }, 20000);

  it.each([
    ['the same matter in other words', `Notes. Zirka has to get forty pallets to its Warszawa warehouse before April, and the goods are insured on the way. ${'q'.repeat(2500)}`, 'forty pallets to its Warszawa warehouse'],
    ['a short run of its words', `Notes. The file also speaks about the insurance of the goods. ${'q'.repeat(2500)}`, 'the insurance of the goods'],
    ['a run of 31 of its letters', `Notes from the file: ${words(31)}, and nothing else changed since then. ${'q'.repeat(2500)}`, words(31)],
    ['a run of 7 of its characters with a digit', `Notes. The identifier ends in 4471-qm as the file writes it. ${'q'.repeat(2500)}`, '4471-qm'],
    // The two runs of the last line of the file and of this answer have the same hash and not one word in common.
    ['another run with the same hash as a run of the file', `Roll of the file: jjfacdvadhuqe pc.hsvcodkfluzqb n, as far as the hash goes. ${'q'.repeat(2500)}`, 'jjfacdvadhuqe pc.hsvcodkfluzqb n'],
  ])('is asked about as before when it holds %s', async (_label, text, quoted) => {
    const session = await host({ env: { OMC_JEV_COMPACT_BLOCKS: 'active' }, start: '/work/app' });
    expectAsked(await session.compact(quoting(text)), quoted);
  }, 20000);

  it('is not told by the words of a result that a secret path alone withholds', async () => {
    const session = await host({ env: { OMC_JEV_COMPACT_PRIVATE_PATHS: '/data/none', OMC_JEV_COMPACT_BLOCKS: 'active' }, start: '/work/app' });
    const rows = handled([TASK, call('t1', 'cat /home/u/.ssh/id_ed25519'), result('t1', file), reply(`Notes. The first row is ZIRKA-4471-qm. ${'q'.repeat(2500)}`), ...steps(8, 10, 3000), ...tail()]);
    const run = await session.compact(rows);
    expect(run.record).toMatchObject({ secret_skipped: 1 }); // the result itself is withheld, as before
    expect(run.body).not.toContain('biuro@zirka.example');
    expectAsked(run, 'ZIRKA-4471-qm');
  }, 20000);

  // Five answers of common words in a conversation of public calls only.
  const common = () => handled([TASK, ...steps(2, 1, 600), reply(`The build finished without errors, and the tests of the changed files pass. ${'c'.repeat(300)}`), ...steps(2, 10, 600), reply(`I read the notes and compared them with the results of the last run. ${'d'.repeat(300)}`), ...steps(2, 20, 600), reply(`The list of open points is shorter now, the rest waits for the review. ${'e'.repeat(300)}`), ...steps(2, 30, 600), reply(`Nothing else changed in the configuration of the project. ${'f'.repeat(300)}`), ...steps(2, 40, 600), reply(`The next step is the documentation of the new option. ${'g'.repeat(300)}`), ...steps(2, 50, 600), ...tail()]);

  it.each([
    ['a list of private paths', { OMC_JEV_COMPACT_BLOCKS: 'active' }],
    ['no list of private paths', { OMC_JEV_COMPACT_BLOCKS: 'active', OMC_JEV_COMPACT_PRIVATE_PATHS: undefined }],
  ])('asks about the same blocks of common words with %s and no call on a private path', async (_label, env) => {
    const session = await host({ env, start: '/work/app' });
    const run = await session.compact(common());
    expect(run.record.blocks.verdicts).toMatchObject({ eligible: 5, known: 0, secret: 0, unchecked: 0, asked: 5 });
    expect(run.record.blocks.verdicts.ask).toMatchObject({ items: 5, answered: 5 });
  }, 20000);

  it('is asked about at a later compaction once the result is a trace', async () => {
    const session = await host({ env: { OMC_JEV_COMPACT_BLOCKS: 'active' }, start: '/work/app', answer: (state) => (state.blocks ? 3 : 0.6) });
    const text = `Notes. The first row of the client list is ZIRKA-4471-qm, the rest is as before. ${'q'.repeat(2500)}`;
    const one = await session.compact(quoting(text));
    expectHeld(one, 'ZIRKA-4471-qm');
    // The result of the call is a trace now: nothing is left to compare the words of the block with.
    const later = await session.compact(handled([...one.out.messages.slice(0, -2), ...steps(8, 100, 3000), ...tail()]));
    expectAsked(later, 'ZIRKA-4471-qm');
  }, 20000);

  it('loses a verdict made while no such result was in the conversation, so that the second round asks about it no more', async () => {
    const session = await host({ env: { OMC_JEV_COMPACT_BLOCKS: 'active' }, start: '/work/app', tokens: 170000 });
    const text = `Notes. The first row of the client list is ZIRKA-4471-qm, the rest is as before. ${'q'.repeat(2500)}`;
    // Jev kept the block while the file was not read in this conversation: its verdict stands. A message of the user follows it, so no trace joins its row.
    const one = await session.compact(handled([TASK, reply(text), { role: 'user', text: 'Thanks, go on.', toolUses: [] }, ...steps(8, 10, 3000), ...tail()]));
    expect(one.record.blocks.verdicts).toMatchObject({ eligible: 1, known: 0, asked: 1 });
    // The file is read afterwards, and a conversation above its target brings the second round, which asks about the blocks Jev kept.
    session.setEnv({ OMC_JEV_COMPACT_TARGET: undefined, OMC_JEV_COMPACT_TARGET_PERCENT: '60' });
    const notes = Array.from({ length: 60 }, (_, k) => [{ role: 'assistant', text: `Note ${k}. ${'r'.repeat(3500)}`, toolUses: [{ tool_use_id: `w${k}`, tool: 'Bash', input: { command: `cat notes-${k}.txt` } }] }, result(`w${k}`, `W${k}-END ${'v'.repeat(600)}`)]).flat();
    const two = await session.compact(handled([...one.out.messages.slice(0, -2), call('r1', 'cat /data/clients/list.csv'), result('r1', file), ...notes, ...tail()]));
    expect(two.record).toMatchObject({ result: 'jev', f2: { ties: { asked: 1, group_items: 56 } }, blocks: { verdicts: { eligible: 59, known: 0, secret: 1, unchecked: 2, asked: 56 } } });
    expect(two.body).not.toContain('ZIRKA-4471-qm');
  }, 20000);

  const noted = `Summary. The first row of the client list is ZIRKA-4471-qm, the rest is as before. ${'q'.repeat(2500)}`;

  it('is held back by the pass before the own request to compact', async () => {
    const session = await host({ env: { OMC_JEV_COMPACT_BLOCKS: 'active', OMC_JEV_COMPACT_AT_PERCENT: '60' } });
    const compacts = [];
    session.$.session.compact = async () => { compacts.push(true); return {}; };
    session.load(handled([TASK, call('t0', 'cd /data/clients && ls'), result('t0', 'T0-END vvv'), call('t1', 'cat list.csv'), result('t1', file), reply(noted), ...steps(40, 10, 5000), { role: 'user', text: 'Good, now sum up the results.', toolUses: [] }, { role: 'assistant', text: 'Summary: done.', toolUses: [] }]));
    const out = await session.handlers['turn.complete'](session.$, { isAborted: false }, async () => 'ok');
    expect(out).toBe('ok');
    expect(compacts).toHaveLength(1);
    expect(session.bodies.join('\n')).not.toContain('ZIRKA-4471-qm');
  }, 20000);

  it('is held back by the pass in the background at the end of a turn', async () => {
    const session = await host({ env: { OMC_JEV_COMPACT_BLOCKS: 'active', OMC_JEV_COMPACT_AT_PERCENT: '60' }, tokens: 100000 });
    // The answer lived a turn: a message of the user came after it.
    session.load(handled([TASK, call('t0', 'cd /data/clients && ls'), result('t0', 'T0-END vvv'), call('t1', 'cat list.csv'), result('t1', file), reply(noted), { role: 'user', text: 'Go on.', toolUses: [] }, ...steps(6, 10, 3000), ...tail()]));
    const turn = () => session.handlers['turn.complete'](session.$, { isAborted: false }, async () => 'ok');
    expect(await turn()).toBe('ok'); // the first turn reads the configuration
    // The pass runs beside the turn and nothing awaits it: it has ended when no call of the host came for a moment.
    let last = Date.now();
    for (const part of ['fs', 'http', 'session', 'env', 'settings', 'clock']) {
      for (const [name, fn] of Object.entries(session.$[part])) if (typeof fn === 'function') session.$[part][name] = (...args) => { last = Date.now(); return fn(...args); };
    }
    expect(await turn()).toBe('ok');
    while (Date.now() - last < 400) await new Promise((resolve) => setTimeout(resolve, 25));
    expect(session.bodies.join('\n')).not.toContain('ZIRKA-4471-qm');
  }, 20000);
});


describe('the estimate the own threshold makes before it asks the host to compact', () => {
  // The search for the candidates takes the block traces in one object of options, and the marks of the directories in the same object: with a list of private paths set and
  // the blocks on, both are passed at once.
  it('asks the host to compact with a list of private paths and the block traces on', async () => {
    const session = await host({ env: { OMC_JEV_COMPACT_BLOCKS: 'active', OMC_JEV_COMPACT_AT_PERCENT: '60' } });
    const compacts = [];
    session.$.session.compact = async () => { compacts.push(true); return {}; };
    session.load(handled([TASK, ...turn([['t0', ...bash('cd /data/clients && ls')]]), ...steps(40, 1, 5000), { role: 'user', text: 'Good, now sum up the results.', toolUses: [] }, { role: 'assistant', text: 'Summary: done.', toolUses: [] }]));
    const out = await session.handlers['turn.complete'](session.$, { isAborted: false }, async () => 'ok');
    expect(out).toBe('ok');
    expect(compacts).toHaveLength(1);
  }, 20000);
});

describe('a call held for copying a withheld result', () => {
  const IDENT = 'ZIRKA-4471-qm';
  // The read of a private file whose result holds the identifier, then a row of public calls whose first one copies it in its input: that row becomes a series of traces.
  const first = () => handled([
    TASK,
    { role: 'assistant', text: 'Step.', toolUses: [{ tool_use_id: 's0', tool: 'Bash', input: { command: 'cat /data/clients/today.md' } }] },
    { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 's0', text: `today: ${IDENT} ${'v'.repeat(600)}`, isError: false }] },
    ...turn([['c0', ...bash(`printf '%s' ${IDENT}`)], ...['build.log', 'notes.log', 'a.txt', 'b.txt', 'c.txt'].map((name, k) => [`p${k + 1}`, ...bash(`cat ${name}`)])]),
    ...steps(8, 1),
    ...tail(),
  ]);

  it('leaves a trace that names no copied word, so no series of traces sends or writes it', async () => {
    const session = await host({ env: TRACING, start: '/work/app' });
    const one = await session.compact(first());
    expect(one.record).toMatchObject({ result: 'jev' });
    expect(one.out.messages.map((m) => m.text ?? '').join('\n')).not.toContain(IDENT);
    expect(traceLines(one, 'a copy of')).toEqual([expect.stringMatching(/^\[compacted\] Bash\(a copy of a withheld result\) - result of \d+ chars removed: withheld, [^;\n]*$/)]);
    session.setEnv({ OMC_JEV_COMPACT_TARGET: undefined, OMC_JEV_COMPACT_TARGET_PERCENT: '60', OMC_JEV_COMPACT_BLOCKS: 'active' });
    session.setScore(3);
    const two = await session.compact(followed(one, 100, 40, 5000));
    // The row of the copy is a series of six traces, sent to Jev and written to its file.
    expect(two.record).toMatchObject({ result: 'jev', series: { series: 1, traces: 6, installed: true } });
    expect(two.body).not.toContain(IDENT);
    expect(two.written).not.toContain(IDENT);
  }, 20000);

  it('holds a copy also in a call whose result is an image, and in a property name', async () => {
    for (const input of [{ prompt: `draw ${IDENT} as a chart` }, { memory: { [IDENT]: 'report' } }]) {
      const image = input.prompt !== undefined;
      const rows = first().map((m) => {
        if (m.role === 'assistant' && m.toolUses?.[0]?.tool_use_id === 'c0') return { ...m, toolUses: [{ ...m.toolUses[0], tool: image ? 'mcp__img__render' : 'project_memory_write', input }] };
        if (image && m.role === 'user' && m.toolResults?.[0]?.tool_use_id === 'c0') return { ...m, toolResults: [{ ...m.toolResults[0], result: [{ type: 'image', source: { type: 'base64', data: 'AAAA' } }] }] };
        return m;
      });
      const session = await host({ env: TRACING, start: '/work/app' });
      const one = await session.compact(handled(rows));
      expect(one.record).toMatchObject({ result: 'jev' });
      expect(one.body, JSON.stringify(input)).not.toContain(IDENT);
      expect(one.out.messages.map((m) => m.text ?? '').join('\n'), JSON.stringify(input)).not.toContain(IDENT);
      session.setEnv({ OMC_JEV_COMPACT_TARGET: undefined, OMC_JEV_COMPACT_TARGET_PERCENT: '60', OMC_JEV_COMPACT_BLOCKS: 'active' });
      session.setScore(3);
      const two = await session.compact(followed(one, 100, 40, 5000));
      expect(two.record).toMatchObject({ result: 'jev' });
      expect(two.body, JSON.stringify(input)).not.toContain(IDENT);
      expect(two.written, JSON.stringify(input)).not.toContain(IDENT);
    }
  }, 30000);

  it('leaves such a trace also when the call was kept whole at the compaction that held it', async () => {
    const session = await host({ start: '/work/app' });
    session.setScore(3);
    const one = await session.compact(first());
    expect(one.record).toMatchObject({ result: 'jev' });
    expect(traceLines(one, 'printf')).toEqual([]); // the call stays whole, its hold goes on to the next compaction
    session.setEnv(TRACING);
    session.setScore(0);
    const two = await session.compact(followed(one, 100));
    expect(two.record).toMatchObject({ result: 'jev' });
    expect(two.out.messages.map((m) => m.text ?? '').join('\n')).not.toContain(IDENT);
    expect(traceLines(two, 'a copy of')).toEqual([expect.stringMatching(/^\[compacted\] Bash\(a copy of a withheld result\) - result of \d+ chars removed: withheld, [^;\n]*$/)]);
    session.setEnv({ OMC_JEV_COMPACT_TARGET: undefined, OMC_JEV_COMPACT_TARGET_PERCENT: '60', OMC_JEV_COMPACT_BLOCKS: 'active' });
    session.setScore(3);
    const three = await session.compact(followed(two, 200, 40, 5000));
    expect(three.record).toMatchObject({ result: 'jev' });
    expect(three.body).not.toContain(IDENT);
    expect(three.written).not.toContain(IDENT);
  }, 30000);
});
