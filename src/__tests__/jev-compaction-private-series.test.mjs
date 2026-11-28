/* global setTimeout, clearTimeout */
/**
 * Tests for hooks/jev-compaction.mjs where two changes meet: the mark of a change of directory (OMC_JEV_COMPACT_PRIVATE_PATHS; `[dir ...]` at the end of the trace of a shell
 * call, which the next compaction reads the directory of the shell from) and the stages that merge traces (OMC_JEV_COMPACT_BLOCKS: a series of traces; OMC_JEV_COMPACT_ARCHIVE:
 * neighbouring traces of one identical call); and the candidate search of the own threshold's estimate with a list of private paths and the block traces both on. Each case runs the
 * module through register(on) in the active mode and reads the whole body of every request to Jev; no network, files are a map in memory.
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
// session.start before the first one. The answers of Jev: the score set with setScore for a result, 3 for a block of text, 0 for a series of traces.
async function host({ env = {}, start = [], tokens = 190000 } = {}) {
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
          return [q, { type: 'score', score: item ? (item.kind === 'trace_series' ? 0 : state.score) : b.state.blocks ? 3 : 0.6, confidence: 0.9 }];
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
    $, handlers, compact,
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
