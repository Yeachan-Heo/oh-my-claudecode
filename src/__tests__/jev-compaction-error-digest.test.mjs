/* global setTimeout, clearTimeout */
/**
 * Tests for the error digest of a trace in hooks/jev-compaction.mjs (OMC_JEV_COMPACT_ERROR_DIGEST=1): a cut result that is an error names its exit code, its first error
 * line and its last line in the trace. Without the switch, a result that is withheld, a task output or a text that masking changes gets the trace it had. No network; files
 * are a map in memory.
 */

import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';

import { errorDigestOf, register, seriesRuns } from '../../hooks/jev-compaction.mjs';

const STATE = '/users/u/.omc/state/jev';
const ARCHIVE = `${STATE}/compaction-archive`;
const SESSION = 'sess-digest';
const ACTIVE_ENV = { OMC_JEV: 'compaction:active', TYPESAFE_API_KEY: 'test-key', HOME: '/users/u' };
const CASCADE = { OMC_JEV_COMPACT_TARGET_PERCENT: '20' };

const TEST_OUT = 'Exit code 1\n> jest\nFAIL src/a.test.ts\n  expected 2, received 3\nTests: 1 failed, 12 passed';
// A long run of the same failure: a trace with a path and a digest costs more than a short result, which the cascade then keeps whole.
const LONG_OUT = `Exit code 1\n> jest\nFAIL src/a.test.ts\n${'  expected 2, received 3\n'.repeat(30)}Tests: 1 failed, 12 passed`;
const DIGEST = ': exit=1, error=FAIL src/a.test.ts, tail=Tests: 1 failed, 12 passed';

const row = (text, extra = {}) => ({ role: 'user', text, toolUses: [], ...extra });
const assistant = (text, toolUses = []) => ({ role: 'assistant', text, toolUses });
const talk = (n) => Array.from({ length: n }, (_, k) => (k % 2 ? assistant(`Answer ${k}.`) : row(`Question ${k}.`)));
const pair = (i, tool, input, text, isError = false) => [assistant(`Step ${i}.`, [{ tool_use_id: `t${i}`, tool, input }]), row('', { toolResults: [{ tool_use_id: `t${i}`, text, isError }] })];
const body = (i) => `Line of notes ${i}. `.repeat(400);
// Eleven plain results among talk, then the calls under test (the newest results, which the cascade cuts first).
const shape = (under) => {
  const w = talk(30);
  return [w[0], ...Array.from({ length: 11 }, (_, k) => pair(k + 10, 'Bash', { command: `cat notes-${k + 10}.txt` }, body(k + 10))).flat(), ...under, ...w.slice(1)];
};
const textsOf = (out) => (out.messages || []).flatMap((m) => [m.text ?? '', ...(m.toolResults || []).map((r) => r.text)]);
const traceLinesOf = (out) => textsOf(out).flatMap((t) => t.split('\n')).filter((l) => l.startsWith('[compacted] '));

/** One compaction through register(on); Jev scores every result 0, so every result is cut. Files are a map; the archive writes into it. */
async function compactRun(env, messages, { tokens = 30000, score = 0 } = {}) {
  const store = new Map();
  const e = { ...ACTIVE_ENV, ...env };
  const api = [];
  for (const m of messages) {
    const content = m.role === 'assistant'
      ? [{ type: 'text', text: m.text }, ...m.toolUses.map((u) => ({ type: 'tool_use', id: u.tool_use_id, name: u.tool, input: u.input }))]
      : [...(m.toolResults || []).map((r) => ({ type: 'tool_result', tool_use_id: r.tool_use_id, content: r.text })), ...(m.text ? [{ type: 'text', text: m.text }] : [])];
    if (m.role === 'user' && api[api.length - 1]?.role === 'user') api[api.length - 1].content.push(...content); else api.push({ role: m.role, content });
  }
  const $ = {
    env: { get: async (n) => e[n] },
    settings: { read: async () => undefined },
    fs: {
      read: async (p) => { if (!store.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return store.get(p); },
      exists: async (p) => store.has(p),
      stat: async () => ({ kind: 'file', size: 1, mtimeMs: 0, isLink: false }),
      write: async (p, t) => { store.set(p, t); },
      list: async (dir) => [...store.entries()].filter(([p]) => p.startsWith(`${dir}/`)).map(([p, t]) => ({ name: p.slice(dir.length + 1), kind: 'file', size: Buffer.byteLength(t) })),
    },
    http: { fetch: async (url, init) => { const b = JSON.parse(init.body); return { ok: true, status: 200, headers: {}, text: JSON.stringify({ answers: Object.fromEntries(Object.keys(b.questions).map((k) => [k, { type: 'score', score, confidence: 0.9 }])) }) }; } },
    clock: { after: (ms, fn) => { const t = setTimeout(fn, ms); return { cancel: () => clearTimeout(t) }; }, sleep: async () => { throw new Error('sleep'); } },
    session: { id: async () => SESSION, usage: async () => ({ context: { tokens, window: 200000 } }), messages: async (o) => (o?.as === 'api' ? api : messages), compact: async () => ({}) },
    ui: { log: () => {}, toast: () => {} },
  };
  const handlers = {};
  register((event, hook) => { handlers[event] = hook; });
  const out = await handlers['session.compact']($, Object.freeze({ trigger: 'manual', messages }), async () => ({ messages: [] }));
  const record = [...store.entries()].filter(([p]) => p.includes('compaction-spool')).map(([, t]) => JSON.parse(t)).find((r) => r.event === 'compact');
  return { out, record, store };
}

describe('errorDigestOf: the fields of an error result', () => {
  it('names the exit code, the first error line and the last line', () => {
    expect(errorDigestOf(TEST_OUT, [])).toBe(DIGEST);
  });

  it('leaves out the tail when it is the error line', () => {
    expect(errorDigestOf('Exit code 2\nerror: boom', [])).toBe(': exit=2, error=error: boom');
  });

  it('has no exit field when no line names an exit code', () => {
    expect(errorDigestOf('step one\nerror: boom\nstep three', [])).toBe(': error=error: boom, tail=step three');
  });

  it('has only the tail when no line matches and no exit code is named, and nothing for an empty text', () => {
    expect(errorDigestOf('all good\nall done', [])).toBe(': tail=all done');
    expect(errorDigestOf('', [])).toBe('');
  });

  it('is empty when masking would change the text (a secret in a line)', () => {
    expect(errorDigestOf('Exit code 1\nerror: key sk_live_abcdefgh12345678', [])).toBe('');
  });

  it('is empty when a line names a private path of the list', () => {
    expect(errorDigestOf('Exit code 1\nerror: /data/clients/a.txt is locked', ['/data/clients'])).toBe('');
  });

  it('reads the first 4000 and the last 2000 characters only', () => {
    const middle = `${'ok line\n'.repeat(700)}error: middle only\n${'ok line\n'.repeat(700)}`;
    expect(middle.length).toBeGreaterThan(6000);
    expect(errorDigestOf(middle, [])).toBe(': tail=ok line');
  });

  it('removes brackets, semicolons and dashes with spaces from the fields', () => {
    expect(errorDigestOf('Exit code 3\nerror: [x]; (y) - z', [])).toBe(': exit=3, error=error: x y z');
  });
});

describe('error digest in the trace (OMC_JEV_COMPACT_ERROR_DIGEST)', () => {
  it('with the switch, a cut error names its exit code, error line and tail in its trace', async () => {
    const { out, record } = await compactRun({ ...CASCADE, OMC_JEV_COMPACT_ERROR_DIGEST: '1' }, shape(pair(1, 'Bash', { command: 'npm test' }, TEST_OUT, true)));
    expect(record).toMatchObject({ result: 'jev' });
    expect(traceLinesOf(out)).toContain(`[compacted] Bash(npm test) - error of ${TEST_OUT.length} chars removed${DIGEST}`);
  });

  it('without the switch, the same error keeps the trace it had', async () => {
    const { out } = await compactRun(CASCADE, shape(pair(1, 'Bash', { command: 'npm test' }, TEST_OUT, true)));
    expect(traceLinesOf(out)).toContain(`[compacted] Bash(npm test) - error of ${TEST_OUT.length} chars removed`);
  });

  it('a task output that is an error gets no digest', async () => {
    const { out } = await compactRun({ ...CASCADE, OMC_JEV_COMPACT_ERROR_DIGEST: '1' }, shape(pair(1, 'TaskOutput', { task_id: 'a1' }, TEST_OUT, true)));
    expect(traceLinesOf(out).some((l) => l.startsWith('[compacted] TaskOutput('))).toBe(true);
    expect(traceLinesOf(out).some((l) => l.includes('exit='))).toBe(false);
  });

  it('a result of a withheld private path gets the withheld reason and no digest', async () => {
    const { out } = await compactRun(
      { ...CASCADE, OMC_JEV_COMPACT_ERROR_DIGEST: '1', OMC_JEV_COMPACT_PRIVATE_PATHS: '/data/clients' },
      shape(pair(1, 'Read', { file_path: '/data/clients/a.txt' }, TEST_OUT, true)),
    );
    const line = traceLinesOf(out).find((l) => l.startsWith('[compacted] Read('));
    expect(line).toContain(': withheld, the call names a private path');
    expect(line).not.toContain('exit=');
  });

  it('a series of two error traces counts two errors', () => {
    const line = `[compacted] Bash(npm test) - error of ${TEST_OUT.length} chars removed${DIGEST}`;
    const runs = seriesRuns(`${line}\n${line}`);
    expect(runs).toHaveLength(1);
    expect(runs[0].stats.errors).toBe(2);
  });

  it('with the archive active, two identical error calls keep two traces with digests and do not merge', async () => {
    const first = pair(1, 'Bash', { command: 'npm test' }, LONG_OUT, true);
    const second = pair(2, 'Bash', { command: 'npm test' }, LONG_OUT, true);
    const { out } = await compactRun({ ...CASCADE, OMC_JEV_COMPACT_ERROR_DIGEST: '1', OMC_JEV_COMPACT_ARCHIVE: 'active' }, shape([...first, ...second]));
    const npm = traceLinesOf(out).filter((l) => l.startsWith('[compacted] Bash(npm test)'));
    expect(npm).toHaveLength(2);
    for (const line of npm) expect(line).toContain(`removed${DIGEST}; full call and result: ${ARCHIVE}/${SESSION}/`);
    expect(traceLinesOf(out).some((l) => / x\d+ - /.test(l))).toBe(false);
  });
});
