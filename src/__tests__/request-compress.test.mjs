/**
 * Request compression (OMC_REQUEST_COMPRESS): the tool results of the engine's requests to the messages endpoint are cut in the
 * body, the original is stored, and a block carries the same bytes in every later request, so the prefix of the body holds.
 * A fake `$` keeps the files in memory; no network.
 */
import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { register } from '../../hooks/jev-compaction.mjs';
import { requestBodyOf, requestCompressFile, toolResultsOf } from '../../scripts/lib/omc-compaction-extras.mjs';
import { ACTIVE_ENV, fakeDollar } from './jev-compaction-tail-harness.mjs';

const ON = { ...ACTIVE_ENV, OMC_REQUEST_COMPRESS: '1' };
const ENGINE = { plugin: 'engine', tier: 'core' };
const MESSAGES = 'https://api.anthropic.com/v1/messages';
const STORE = '/home/u/.omc/state/compress/sess-1';
// About 70 KB of distinct lines: the cut keeps the head and the tail of it.
const LOG = Array.from({ length: 2000 }, (_, i) => `step ${i} ${'.'.repeat(20)} done`).join('\n');
const TASK = { role: 'user', content: 'task' };
const toolUse = (id, name) => ({ role: 'assistant', content: [{ type: 'tool_use', id, name, input: {} }] });
const toolResult = (id, text) => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] });

function hooksWith() {
  const handlers = {};
  register((event, hook) => { handlers[event] = hook; });
  return handlers;
}

/** One request of the host: the body of `messages` goes through the http.fetch hook; `sent` is what `next` was given. */
async function request(handlers, fake, messages, { origin = ENGINE, body = undefined } = {}) {
  const sent = [];
  const next = async (e) => { sent.push(e); return 'RESPONSE'; };
  next.origin = origin;
  const e = { url: MESSAGES, init: { method: 'POST', body: body ?? JSON.stringify({ model: 'm', messages }) } };
  const answer = await handlers['http.fetch'](fake.$, e, next);
  return { e, sent: sent[0], answer };
}

describe('request compression', () => {
  it('cuts only the tools PostToolUse cuts: an Agent result and an MCP result the list does not name are sent as they were', async () => {
    const fake = fakeDollar({ env: ON });
    const agent = await request(hooksWith(), fake, [TASK, toolUse('t1', 'Agent'), toolResult('t1', LOG)]);
    const mcp = await request(hooksWith(), fake, [TASK, toolUse('t2', 'mcp__x__y'), toolResult('t2', LOG)]);
    expect(JSON.parse(agent.sent.init.body).messages[2].content[0].content).toBe(LOG);
    expect(JSON.parse(mcp.sent.init.body).messages[2].content[0].content).toBe(LOG);
  });

  it('cuts an MCP result that OMC_COMPRESS_TOOLS names', async () => {
    const fake = fakeDollar({ env: { ...ON, OMC_COMPRESS_TOOLS: 'mcp__x__y' } });
    const { sent } = await request(hooksWith(), fake, [TASK, toolUse('t1', 'mcp__x__y'), toolResult('t1', LOG)]);
    expect(JSON.parse(sent.init.body).messages[2].content[0].content).toContain('[omc-compressed: ');
  });

  it('replaces a cut tool result in the body, stores its original and names the file in the marker', async () => {
    const fake = fakeDollar({ env: ON });
    const { sent, answer } = await request(hooksWith(), fake, [TASK, toolUse('t1', 'Bash'), toolResult('t1', LOG)]);
    expect(answer).toBe('RESPONSE');
    const text = JSON.parse(sent.init.body).messages[2].content[0].content;
    expect(text).toContain('[omc-compressed: ');
    expect(text).toContain(`original: ${STORE}/t1.txt`);
    expect(fake.files.get(`${STORE}/t1.txt`)).toBe(LOG);
  });

  it('gives a block the same bytes in every later request, so the body up to the end of that block is the same', async () => {
    const fake = fakeDollar({ env: ON });
    const handlers = hooksWith();
    const first = await request(handlers, fake, [TASK, toolUse('t1', 'Bash'), toolResult('t1', LOG)]);
    const second = await request(handlers, fake, [TASK, toolUse('t1', 'Bash'), toolResult('t1', LOG), toolUse('t2', 'Bash'), toolResult('t2', 'short new result')]);
    const body1 = first.sent.init.body;
    const body2 = second.sent.init.body;
    expect(body1).toContain('[omc-compressed: ');
    // The first body without its closing `]}` is a prefix of the second: the messages 1 to 3 are the same bytes.
    expect(body2.startsWith(body1.slice(0, -2))).toBe(true);
  });

  it('never cuts a Read result', async () => {
    const fake = fakeDollar({ env: ON });
    const { e, sent } = await request(hooksWith(), fake, [TASK, toolUse('t1', 'Read'), toolResult('t1', LOG)]);
    expect(sent).toBe(e);
    expect(fake.files.size).toBe(0);
  });

  it('leaves a result alone when its tool is not known from the body', async () => {
    const fake = fakeDollar({ env: ON });
    const { e, sent } = await request(hooksWith(), fake, [TASK, toolResult('t9', LOG)]);
    expect(sent).toBe(e);
    expect(fake.files.size).toBe(0);
  });

  it('passes a body that is not JSON on unchanged', async () => {
    const fake = fakeDollar({ env: ON });
    const { e, sent } = await request(hooksWith(), fake, [], { body: 'not json' });
    expect(sent).toBe(e);
    expect(fake.files.size).toBe(0);
  });

  it('passes a call that does not come from the engine on unchanged', async () => {
    const fake = fakeDollar({ env: ON });
    const { e, sent } = await request(hooksWith(), fake, [TASK, toolUse('t1', 'Bash'), toolResult('t1', LOG)], { origin: { plugin: 'other', tier: 'core' } });
    expect(sent).toBe(e);
  });

  it('is off without OMC_REQUEST_COMPRESS=1', async () => {
    const fake = fakeDollar({ env: ACTIVE_ENV });
    const { e, sent } = await request(hooksWith(), fake, [TASK, toolUse('t1', 'Bash'), toolResult('t1', LOG)]);
    expect(sent).toBe(e);
  });

  it('is off while the compaction point is off', async () => {
    const fake = fakeDollar({ env: { OMC_REQUEST_COMPRESS: '1', HOME: '/home/u' } });
    const { e, sent } = await request(hooksWith(), fake, [TASK, toolUse('t1', 'Bash'), toolResult('t1', LOG)]);
    expect(sent).toBe(e);
  });

  it('is off with OMC_HEADROOM=1, which compresses the requests by itself', async () => {
    const fake = fakeDollar({ env: { ...ON, OMC_HEADROOM: '1' } });
    const { e, sent } = await request(hooksWith(), fake, [TASK, toolUse('t1', 'Bash'), toolResult('t1', LOG)]);
    expect(sent).toBe(e);
    expect(fake.files.size).toBe(0);
  });

  it('leaves the block as it was when its original cannot be stored', async () => {
    const fake = fakeDollar({ env: ON, failWrite: () => true });
    const { e, sent } = await request(hooksWith(), fake, [TASK, toolUse('t1', 'Bash'), toolResult('t1', LOG)]);
    expect(sent.init.body).toBe(e.init.body);
  });

  it('masks the secrets of a result before its original is stored, and the body carries no secret', async () => {
    const secret = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123';
    const fake = fakeDollar({ env: ON });
    const { sent } = await request(hooksWith(), fake, [TASK, toolUse('t1', 'Bash'), toolResult('t1', `token ${secret}\n${LOG}`)]);
    expect(fake.files.get(`${STORE}/t1.txt`)).toBeDefined();
    expect(fake.files.get(`${STORE}/t1.txt`)).not.toContain(secret);
    expect(sent.init.body).not.toContain(secret);
  });

  it('a JSON result that loses items is cut to its kept items with one marker, and the whole document is stored', async () => {
    const items = Array.from({ length: 400 }, (_, i) => ({ [`k${i}`]: `value ${i} done` }));
    const text = JSON.stringify(items);
    const fake = fakeDollar({ env: ON });
    const { sent } = await request(hooksWith(), fake, [TASK, toolUse('t1', 'Bash'), toolResult('t1', text)]);
    const [head, marker, ...rest] = JSON.parse(sent.init.body).messages[2].content[0].content.split('\n');
    expect(JSON.parse(head)).toEqual([items[0], items[1], items[2], items[397], items[398], items[399]]);
    expect(marker).toBe(`[omc-compressed: 6 of 400 items; original: ${STORE}/t1.txt]`);
    expect(rest).toEqual([]);
    expect(fake.files.get(`${STORE}/t1.txt`)).toBe(text);
  });

  it('a JSON result that only loses its whitespace is sent minified, and nothing is stored', async () => {
    const doc = { values: Array.from({ length: 1000 }, (_, i) => i) };
    const fake = fakeDollar({ env: ON });
    const { sent } = await request(hooksWith(), fake, [TASK, toolUse('t1', 'Bash'), toolResult('t1', JSON.stringify(doc, null, 4))]);
    expect(JSON.parse(sent.init.body).messages[2].content[0].content).toBe(JSON.stringify(doc));
    expect(fake.files.size).toBe(0);
  });

  it('a block whose original could not be stored stays as it was in a later request, even when the store works again', async () => {
    let failing = true;
    const fake = fakeDollar({ env: ON, failWrite: () => failing });
    const handlers = hooksWith();
    const first = await request(handlers, fake, [TASK, toolUse('t1', 'Bash'), toolResult('t1', LOG)]);
    failing = false;
    const second = await request(handlers, fake, [TASK, toolUse('t1', 'Bash'), toolResult('t1', LOG)]);
    expect(first.sent).toBe(first.e);
    expect(second.sent).toBe(second.e);
  });

  it('a block cut in one request keeps the same cut in a later request whose original cannot be stored', async () => {
    let failing = false;
    const fake = fakeDollar({ env: ON, failWrite: () => failing });
    const handlers = hooksWith();
    const first = await request(handlers, fake, [TASK, toolUse('t1', 'Bash'), toolResult('t1', LOG)]);
    const cut = JSON.parse(first.sent.init.body).messages[2].content[0].content;
    failing = true;
    const second = await request(handlers, fake, [TASK, toolUse('t1', 'Bash'), toolResult('t1', LOG)]);
    expect(cut).toContain('[omc-compressed: ');
    expect(JSON.parse(second.sent.init.body).messages[2].content[0].content).toBe(cut);
  });
});

describe('the rules of the request compression', () => {
  const USER = '/home/u/.config/claude-omc/compress-rules.json';
  const PROJECT = '/work/.omc/compress-rules.json';
  const TRUST = '/home/u/.config/claude-omc/compress-trust.json';
  const PASSTHROUGH = JSON.stringify({ rules: [{ match: { tool: 'Bash' }, passthrough: true }] });
  const storedOriginals = (fake) => [...fake.files.keys()].filter((p) => p.startsWith(STORE));
  const resultSent = async (fake) => {
    const { sent } = await request(hooksWith(), fake, [TASK, toolUse('t1', 'Bash'), toolResult('t1', LOG)]);
    return JSON.parse(sent.init.body).messages[2].content[0].content;
  };
  // A session in a subdirectory of a repository, with a project rules file at its root.
  const withProjectRules = () => {
    const fake = fakeDollar({ env: ON });
    fake.$.session.cwd = async () => '/work/src';
    fake.files.set('/work/.git', '');
    fake.files.set(PROJECT, PASSTHROUGH);
    return fake;
  };

  it('a passthrough rule of the user file keeps a Bash result as it is: no cut and no original', async () => {
    const fake = fakeDollar({ env: ON });
    fake.files.set(USER, PASSTHROUGH);
    expect(await resultSent(fake)).toBe(LOG);
    expect(storedOriginals(fake)).toEqual([]);
  });

  it('a project rules file that the trust file does not hold does not apply: the result is cut', async () => {
    expect(await resultSent(withProjectRules())).toContain('[omc-compressed: ');
  });

  it('a project rules file applies once the trust file holds its sha256, found from a subdirectory', async () => {
    const fake = withProjectRules();
    fake.files.set(TRUST, JSON.stringify({ trusted: [{ sha256: createHash('sha256').update(PASSTHROUGH).digest('hex') }] }));
    expect(await resultSent(fake)).toBe(LOG);
    expect(storedOriginals(fake)).toEqual([]);
  });
  it('with OMC_STATE_DIR set the request compression is off: a Bash result is sent as it was and nothing is stored', async () => {
    const fake = fakeDollar({ env: { ...ON, OMC_STATE_DIR: '/state' } });
    expect(await resultSent(fake)).toBe(LOG);
    expect(storedOriginals(fake)).toEqual([]);
  });

  it('a submodule checkout takes the project rules of its superproject, as PostToolUse does', async () => {
    const fake = fakeDollar({ env: ON });
    fake.$.session.cwd = async () => '/work/sub/src';
    fake.files.set('/work/.git', '');
    fake.files.set('/work/sub/.git', 'gitdir: ../.git/modules/sub\n');
    fake.files.set(PROJECT, PASSTHROUGH);
    fake.files.set(TRUST, JSON.stringify({ trusted: [{ sha256: createHash('sha256').update(PASSTHROUGH).digest('hex') }] }));
    expect(await resultSent(fake)).toBe(LOG);
    expect(storedOriginals(fake)).toEqual([]);
  });

  it('a submodule checkout inside a linked worktree takes the project rules of its superproject too', async () => {
    const fake = fakeDollar({ env: ON });
    fake.$.session.cwd = async () => '/work/sub/src';
    fake.files.set('/work/.git', '');
    fake.files.set('/work/sub/.git', 'gitdir: ../../.git/worktrees/wt/modules/sub\n');
    fake.files.set(PROJECT, PASSTHROUGH);
    fake.files.set(TRUST, JSON.stringify({ trusted: [{ sha256: createHash('sha256').update(PASSTHROUGH).digest('hex') }] }));
    expect(await resultSent(fake)).toBe(LOG);
    expect(storedOriginals(fake)).toEqual([]);
  });

  it('a passthrough rule with a command pattern keeps a Bash result only when its command matches', async () => {
    const bash = (id, command) => ({ role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] });
    const fake = fakeDollar({ env: ON });
    fake.files.set(USER, JSON.stringify({ rules: [{ match: { tool: 'Bash', command: '^make ' }, passthrough: true }] }));
    const handlers = hooksWith();
    const make = await request(handlers, fake, [TASK, bash('t1', 'make all'), toolResult('t1', LOG)]);
    const npm = await request(handlers, fake, [TASK, bash('t2', 'npm test'), toolResult('t2', LOG)]);
    expect(JSON.parse(make.sent.init.body).messages[2].content[0].content).toBe(LOG);
    expect(JSON.parse(npm.sent.init.body).messages[2].content[0].content).toContain('[omc-compressed: ');
    expect(storedOriginals(fake)).toEqual([`${STORE}/t2.txt`]);
  });
});

describe('the helpers of the request compression', () => {
  it('reads a body only when it is JSON with a messages array', () => {
    expect(requestBodyOf('{"messages":[]}')).toEqual({ messages: [] });
    expect([requestBodyOf('not json'), requestBodyOf('{"model":"m"}'), requestBodyOf('[]'), requestBodyOf('null')]).toEqual([null, null, null, null]);
  });

  it('lists the tool results that carry text, with the name of their tool from the body', () => {
    const body = {
      messages: [
        toolUse('a', 'Bash'),
        { role: 'user', content: [
          { type: 'tool_result', tool_use_id: 'a', content: 'plain' },
          { type: 'tool_result', tool_use_id: 'a', content: [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }] },
          { type: 'tool_result', tool_use_id: 'a', content: [{ type: 'image', source: {} }] },
          { type: 'tool_result', tool_use_id: 'z', content: 'no tool named' },
        ] },
      ],
    };
    expect(toolResultsOf(body).map((r) => [r.id, r.name, r.text])).toEqual([
      ['a', 'Bash', 'plain'],
      ['a', 'Bash', 'one\ntwo'],
      ['z', '', 'no tool named'],
    ]);
  });

  it('names the original of a tool result by the session and the tool use id, with unsafe characters replaced', () => {
    expect(requestCompressFile('sess-1', 'toolu_01A')).toBe('sess-1/toolu_01A.txt');
    expect(requestCompressFile('a/b c', 'x.y')).toBe('a_b_c/x_y.txt');
  });
});
