import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Buffer } from 'node:buffer';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { messageRefContext, replyList } from '../../scripts/lib/message-ref.mjs';

globalThis.h = (tag, props, ...children) => ({ tag, props, children });
const hooksDir = join(import.meta.dirname, '..', '..', 'hooks');
const modules = JSON.parse(readFileSync(join(hooksDir, 'hooks.json'), 'utf8')).modules;

const UUID = 'a3f9c21e-1111-4222-8333-444455556666';
const line = (type, id, uuid, content) => JSON.stringify({ type, uuid, message: { id, content } });
const TRANSCRIPT = [
  line('assistant', 'msg_A', 'deadbee0-0000', [{ type: 'thinking', thinking: 'x' }]),
  line('assistant', 'msg_A', UUID, [{ type: 'text', text: 'hello' }]),
  line('user', undefined, 'ffffffff-0000', [{ type: 'text', text: 'q' }]),
].join('\n');

// The hooks of the module that hooks.json names, loaded fresh: it keeps its state per session.
let hooks;
beforeEach(async () => {
  vi.resetModules();
  hooks = {};
  const { register } = await import(pathToFileURL(join(hooksDir, modules[0])).href);
  register((event, matcher, hook) => { hooks[typeof matcher === 'function' ? event : `${event}:${Object.values(matcher)[0]}`] = hook ?? matcher; });
});

function fakeDollar({ env = {}, transcript = TRANSCRIPT } = {}) {
  const calls = { fill: [], commands: [], invalidate: 0, reads: 0, readCalls: [], timers: [] };
  const state = { transcript };
  const values = { OMC_MESSAGE_REF: '1', ...env };
  const $ = {
    env: { get: async (name) => values[name] },
    session: { info: async () => ({ transcriptPath: '/t.jsonl' }), messages: async () => [{ role: 'assistant', text: 'hi', uuid: UUID }] },
    fs: {
      stat: async () => ({ size: Buffer.byteLength(state.transcript) }),
      read: async (_path, { offset = 0, length } = {}) => {
        calls.reads += 1;
        calls.readCalls.push({ offset, length });
        const bytes = Buffer.from(state.transcript);
        return bytes.subarray(offset, length === undefined ? bytes.length : offset + length).toString('utf8');
      },
    },
    clock: { after: (ms, run) => { calls.timers.push({ ms, run }); } },
    ui: { resolve: () => ({ Box: 'Box', Text: 'Text', Button: 'Button' }), invalidate: () => { calls.invalidate += 1; } },
    command: { register: async (c) => { calls.commands.push(c.name); } },
    prompt: { fill: async (f) => { calls.fill.push(f.text); return {}; } },
  };
  return { $, calls, state };
}

const draw = ($, requestId, row = 'ROW') => hooks['ui.render:AssistantMessage']($, { requestId, props: { text: 'hello' } }, async () => row);
const tagOf = (tree) => tree?.children?.[1]?.children?.[0];

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// Runs the pending timers, each at its own time, until none is left.
async function drainTimers(calls) {
  const delays = [];
  while (calls.timers.length) {
    if (delays.length > 50) throw new Error('the timers do not end');
    const { ms, run } = calls.timers.shift();
    delays.push(ms);
    vi.setSystemTime(Date.now() + ms);
    await run();
  }
  return delays;
}

describe('message-ref UI module', () => {
  it('is the one module of the plugin', () => {
    expect(modules).toEqual(['./message-ref-ui.mjs']);
  });

  it('tags a reply row with the uuid of its text entry', async () => {
    const { $ } = fakeDollar();
    const tree = await draw($, 'msg_A-t0');
    expect(tree.children[0]).toBe('ROW');
    expect(tagOf(tree)).toBe('#a3f9c21');
  });

  it('tags the same id #? lists when an empty text entry precedes the reply text', async () => {
    const transcript = [
      line('assistant', 'msg_A', 'aaaaaaa1-0000', [{ type: 'text', text: ' \n ' }]),
      line('assistant', 'msg_A', 'bbbbbbb2-0000', [{ type: 'text', text: 'hello' }]),
    ].join('\n');
    const { $ } = fakeDollar({ transcript });
    expect(tagOf(await draw($, 'msg_A-t0'))).toBe('#bbbbbbb');
    const directory = mkdtempSync(join(tmpdir(), 'message-ref-ui-list-'));
    try {
      const file = join(directory, 'transcript.jsonl');
      writeFileSync(file, transcript);
      const list = replyList({ prompt: '#?', transcript_path: file });
      expect(list).toContain('#bbbbbbb  hello');
      expect(list).not.toContain('#aaaaaaa');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ['an API-error reply', { type: 'assistant', uuid: 'eeeeeee5-0000', isApiErrorMessage: true, message: { id: 'msg_E', content: [{ type: 'text', text: 'API error body' }] } }],
    ['a synthetic reply', { type: 'assistant', uuid: 'fffffff6-0000', message: { id: 'msg_S', model: '<synthetic>', content: [{ type: 'text', text: 'Synthetic reply body' }] } }],
    ['a sidechain reply', { type: 'assistant', uuid: 'ddddddd4-0000', isSidechain: true, message: { id: 'msg_D', content: [{ type: 'text', text: 'Sidechain reply body' }] } }],
    ['a meta reply', { type: 'assistant', uuid: 'ccccccc3-0000', isMeta: true, message: { id: 'msg_M', content: [{ type: 'text', text: 'Meta reply body' }] } }],
    ['a compact summary', { type: 'assistant', uuid: 'bbbbbbb2-0000', isCompactSummary: true, message: { id: 'msg_C', content: [{ type: 'text', text: 'Summary body' }] } }],
  ])('does not tag %s that #? does not list', async (_name, entry) => {
    const transcript = JSON.stringify(entry);
    const { $ } = fakeDollar({ transcript });
    expect(await draw($, `${entry.message.id}-t0`)).toBe('ROW');
    const directory = mkdtempSync(join(tmpdir(), 'message-ref-ui-list-'));
    try {
      const file = join(directory, 'transcript.jsonl');
      writeFileSync(file, transcript);
      expect(replyList({ prompt: '#?', transcript_path: file })).toBe('No earlier replies in this session.');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('tags and offers the menu action for a provider-prefixed message id', async () => {
    const transcript = line('assistant', 'msg_bdrk_01ABC', 'bdrk001-0000', [{ type: 'text', text: 'hello' }]);
    const { $, calls } = fakeDollar({ transcript });
    expect(tagOf(await draw($, 'msg_bdrk_01ABC-t0'))).toBe('#bdrk001');
    const menu = await hooks['ui.render:ContextMenu']($, { props: { row: { component: 'AssistantMessage', requestId: 'msg_bdrk_01ABC-t2' } } }, async () => 'EXISTING MENU');
    const button = menu.children[1];
    expect(button.children[0]).toBe('Reply to this (#bdrk001)');
    await button.props.onPress();
    expect(calls.fill).toEqual([' #bdrk001 ']);
  });

  it('reads only the last 4 MiB of an oversized transcript', async () => {
    const oldLine = line('assistant', 'msg_OLD', 'old0000-0000', [{ type: 'text', text: 'old' }]);
    const newLine = line('assistant', 'msg_NEW', 'new0000-0000', [{ type: 'text', text: 'recent' }]);
    const transcript = [oldLine, JSON.stringify({ type: 'system', content: 'x'.repeat(4 * 1024 * 1024 + 1024) }), newLine].join('\n');
    const size = Buffer.byteLength(transcript);
    const { $, calls } = fakeDollar({ transcript });
    const [recent, older] = await Promise.all([draw($, 'msg_NEW-t0'), draw($, 'msg_OLD-t0')]);
    expect(tagOf(recent)).toBe('#new0000');
    expect(older).toBe('ROW');
    expect(calls.reads).toBe(1);
    expect(calls.readCalls).toEqual([{ offset: size - 4 * 1024 * 1024, length: 4 * 1024 * 1024 }]);
  });

  it('registers /msg-id on session.start and passes the event on', async () => {
    const { $, calls } = fakeDollar();
    expect(await hooks['session.start']($, { cwd: '/x' }, async (e) => e.cwd)).toBe('/x');
    expect(calls.commands).toEqual(['msg-id']);
  });

  it('keeps the existing menu and puts the id in the prompt from the reply action and from /msg-id', async () => {
    const { $, calls } = fakeDollar();
    let nextCalls = 0;
    const menu = await hooks['ui.render:ContextMenu']($, { props: { row: { component: 'AssistantMessage', requestId: 'msg_A-t1' } } }, async () => { nextCalls += 1; return 'EXISTING MENU'; });
    expect(nextCalls).toBe(1);
    expect(menu.children[0]).toBe('EXISTING MENU');
    const button = menu.children[1];
    expect(button.children[0]).toBe('Reply to this (#a3f9c21)');
    await button.props.onPress();
    await hooks['command.run:msg-id']($, {}, async () => ({}));
    expect(calls.fill).toEqual([' #a3f9c21 ', ' #a3f9c21 ']);
  });

  it('inserts references that the real REF_PATTERN matches after a non-space draft', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'message-ref-ui-'));
    try {
      const transcript = join(directory, 'transcript.jsonl');
      writeFileSync(transcript, [
        line('user', undefined, 'ffffffff-0000', [{ type: 'text', text: 'q' }]),
        line('assistant', 'msg_A', UUID, [{ type: 'text', text: 'hello' }]),
      ].join('\n') + '\n');
      const { $, calls } = fakeDollar();
      const menu = await hooks['ui.render:ContextMenu']($, { props: { row: { component: 'AssistantMessage', requestId: 'msg_A-t0' } } }, async () => 'MENU');
      await menu.children[1].props.onPress();
      await hooks['command.run:msg-id']($, {}, async () => ({}));
      expect(calls.fill).toHaveLength(2);
      for (const inserted of calls.fill) {
        const context = messageRefContext({ prompt: `expand${inserted}please`, transcript_path: transcript }, 9500);
        expect(context).toContain('#a3f9c21 is your last reply');
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('shows the /msg-id denial and leaves the prompt alone', async () => {
    const { $, calls } = fakeDollar();
    $.session.messages = async () => ({ deny: 'Message history is not available.' });
    const result = await hooks['command.run:msg-id']($, {}, async () => ({}));
    expect(result).toEqual({ text: 'Message history is not available.', isTextDisplayOnly: true });
    expect(calls.fill).toEqual([]);
  });

  it.each([
    ['an empty history', []],
    ['no eligible assistant reply', [
      { role: 'user', text: 'hi', uuid: UUID },
      { role: 'assistant', text: '', uuid: UUID },
      { role: 'assistant', text: 'no id' },
    ]],
    ['only whitespace-only assistant replies', [
      { role: 'user', text: 'hi', uuid: 'ffffffff-0000' },
      { role: 'assistant', text: ' \n\t ', uuid: 'bbbbbbb2-0000' },
    ]],
  ])('says there is no earlier reply and leaves the prompt alone for %s', async (_name, rows) => {
    const { $, calls } = fakeDollar();
    $.session.messages = async () => rows;
    const result = await hooks['command.run:msg-id']($, {}, async () => ({}));
    expect(result).toEqual({ text: 'No earlier reply.', isTextDisplayOnly: true });
    expect(calls.fill).toEqual([]);
  });

  it('uses the preceding reply when a whitespace-only assistant row comes last', async () => {
    const { $, calls } = fakeDollar();
    $.session.messages = async () => [
      { role: 'assistant', text: 'hi', uuid: UUID },
      { role: 'assistant', text: ' \n\t ', uuid: 'bbbbbbb2-0000' },
    ];
    const result = await hooks['command.run:msg-id']($, {}, async () => ({}));
    expect(result).toEqual({});
    expect(calls.fill).toEqual([' #a3f9c21 ']);
  });

  it('inserts the lowercase prefix that the resolver lists for an uppercase uuid', async () => {
    const { $, calls } = fakeDollar();
    $.session.messages = async () => [{ role: 'assistant', text: 'hi', uuid: UUID.toUpperCase() }];
    const result = await hooks['command.run:msg-id']($, {}, async () => ({}));
    expect(result).toEqual({});
    expect(calls.fill).toEqual([' #a3f9c21 ']);
  });

  it('leaves the menu alone when the assistant reply id is not mapped', async () => {
    const { $, calls } = fakeDollar();
    const menu = await hooks['ui.render:ContextMenu']($, { props: { row: { component: 'AssistantMessage', requestId: 'msg_MISSING-t0' } } }, async () => 'EXISTING');
    expect(menu).toBe('EXISTING');
    expect(calls.fill).toEqual([]);
  });

  it.each([
    ['a summary row', { isSummary: true, text: 'hello' }],
    ['a row without text', { text: undefined }],
    ['a whitespace-only row', { text: ' \n ' }],
  ])('does not tag %s', async (_name, props) => {
    const { $, calls } = fakeDollar();
    expect(await hooks['ui.render:AssistantMessage']($, { requestId: 'msg_A-t0', props }, async () => 'ROW')).toBe('ROW');
    expect(calls.reads).toBe(0);
  });

  it('leaves a row untagged when the session has no transcript path', async () => {
    const { $, calls } = fakeDollar();
    $.session.info = async () => ({});
    expect(await draw($, 'msg_A-t0')).toBe('ROW');
    expect(calls.reads).toBe(0);
  });

  it('leaves a row untagged when reading the transcript fails', async () => {
    const { $, calls } = fakeDollar();
    $.fs.stat = async () => { throw new Error('EACCES'); };
    expect(await draw($, 'msg_A-t0')).toBe('ROW');
    expect(calls.timers).toHaveLength(1);
  });

  it('leaves a row untagged when the transcript read returns no text', async () => {
    const { $, calls } = fakeDollar();
    $.fs.read = async () => { calls.reads += 1; return null; };
    expect(await draw($, 'msg_A-t0')).toBe('ROW');
    expect(calls.reads).toBe(1);
  });

  it('skips damaged lines and keeps the first id of a repeated message', async () => {
    const transcript = [
      '{"bad":"text",',
      line('assistant', 'msg_A', 'first00-0000', [{ type: 'text', text: 'first' }]),
      line('assistant', 'msg_A', 'second0-0000', [{ type: 'text', text: 'second' }]),
      line('user', 'msg_U', 'user000-0000', [{ type: 'text', text: 'not a reply' }]),
    ].join('\n');
    const { $, calls } = fakeDollar({ transcript });
    expect(tagOf(await draw($, 'msg_A-t0'))).toBe('#first00');
    expect(calls.reads).toBe(1);
  });

  it('passes session.start on when the command API cannot register', async () => {
    const { $ } = fakeDollar();
    $.command = { register: async () => { throw new Error('no commands'); } };
    expect(await hooks['session.start']($, { cwd: '/x' }, async (e) => e.cwd)).toBe('/x');
  });

  it('passes turn.complete on without reading when no reply is missing', async () => {
    const { $, calls } = fakeDollar();
    expect(await hooks['turn.complete']($, 'E', async (e) => e)).toBe('E');
    expect(calls.reads).toBe(0);
  });

  it('draws nothing and adds no command when reading the switches fails', async () => {
    const { $, calls } = fakeDollar();
    $.env.get = async () => { throw new Error('no env'); };
    expect(await draw($, 'msg_A-t0')).toBe('ROW');
    await hooks['session.start']($, {}, async () => {});
    expect(calls.commands).toEqual([]);
    expect(calls.reads).toBe(0);
  });

  it('adds no second tag to a row another copy already tagged', async () => {
    const { $ } = fakeDollar();
    const tagged = { tag: 'Box', props: {}, children: ['ROW', { tag: 'Text', props: { dimColor: true }, children: ['#a3f9c21'] }] };
    expect(await draw($, 'msg_A-t0', tagged)).toBe(tagged);
  });

  it('leaves other rows and malformed ids alone', async () => {
    const { $, calls } = fakeDollar();
    for (const requestId of ['not-a-message', 'msg_-t0', 'msg_bdrk_-t0', 'msg_A', 'msg_A-t', 'msg_A-t0x']) {
      expect(await draw($, requestId)).toBe('ROW');
    }
    expect(calls.reads).toBe(0);
    expect(await hooks['ui.render:ContextMenu']($, { props: { row: { component: 'UserMessage', requestId: 'msg_A-t0' } } }, async () => 'NONE')).toBe('NONE');
  });

  describe('a reply that is not in the transcript', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      return () => vi.useRealTimers();
    });

    it('is given up after five retries, without reading an unchanged transcript again', async () => {
      const { $, calls } = fakeDollar();
      expect(await draw($, 'msg_OLD-t0')).toBe('ROW');
      expect(await drainTimers(calls)).toEqual([2500, 5000, 10000, 20000, 40000]);
      expect(await draw($, 'msg_OLD-t0')).toBe('ROW');
      expect(calls.timers).toEqual([]);
      expect(calls.reads).toBe(1);
      expect(calls.invalidate).toBe(0);
    });

    it('gets its id at the end of the turn when it took longer than the retries', async () => {
      const { $, calls, state } = fakeDollar();
      await draw($, 'msg_B-t0');
      await drainTimers(calls);
      state.transcript += `\n${line('assistant', 'msg_B', 'b0b0b0b1-0000', [{ type: 'text', text: 'late' }])}`;
      expect(await hooks['turn.complete']($, 'E', async (e) => e)).toBe('E');
      expect(calls.invalidate).toBe(1);
      expect(tagOf(await draw($, 'msg_B-t0'))).toBe('#b0b0b0b');
    });

    it('reads again at the end of the turn when a render read was in flight before the append', async () => {
      const { $, calls, state } = fakeDollar();
      await draw($, 'msg_B-t0');
      await drainTimers(calls);
      expect(calls.reads).toBe(1);

      const releaseRead = deferred();
      const readStarted = deferred();
      const read = $.fs.read;
      let defer = true;
      $.fs.read = async (...args) => {
        const text = await read(...args);
        if (defer) {
          defer = false;
          readStarted.resolve();
          await releaseRead.promise;
        }
        return text;
      };

      state.transcript += `\n${JSON.stringify({ type: 'system', content: 'pad' })}`;
      vi.setSystemTime(Date.now() + 3000);
      const pending = draw($, 'msg_C-t0');
      await readStarted.promise;
      state.transcript += `\n${line('assistant', 'msg_B', 'b0b0b0b1-0000', [{ type: 'text', text: 'late' }])}`;
      const turn = hooks['turn.complete']($, 'E', async (e) => e);
      releaseRead.resolve();
      expect(await turn).toBe('E');
      expect(await pending).toBe('ROW');
      expect(calls.reads).toBe(3);
      expect(calls.invalidate).toBe(1);
      expect(tagOf(await draw($, 'msg_B-t0'))).toBe('#b0b0b0b');
    });

    it('shares one follow-up read for forced refreshes that arrive while a read is in flight', async () => {
      const { $, calls, state } = fakeDollar();
      await draw($, 'msg_B-t0');
      await drainTimers(calls);

      const releaseRead = deferred();
      const readStarted = deferred();
      const read = $.fs.read;
      let defer = true;
      $.fs.read = async (...args) => {
        const text = await read(...args);
        if (defer) {
          defer = false;
          readStarted.resolve();
          await releaseRead.promise;
        }
        return text;
      };

      state.transcript += `\n${JSON.stringify({ type: 'system', content: 'pad' })}`;
      vi.setSystemTime(Date.now() + 3000);
      const pending = draw($, 'msg_C-t0');
      await readStarted.promise;
      state.transcript += `\n${line('assistant', 'msg_B', 'b0b0b0b1-0000', [{ type: 'text', text: 'late' }])}`;
      const first = hooks['turn.complete']($, 'E1', async (e) => e);
      const second = hooks['turn.complete']($, 'E2', async (e) => e);
      releaseRead.resolve();
      expect(await Promise.all([first, second])).toEqual(['E1', 'E2']);
      expect(await pending).toBe('ROW');
      expect(calls.reads).toBe(3);
      expect(calls.invalidate).toBe(1);
      expect(tagOf(await draw($, 'msg_B-t0'))).toBe('#b0b0b0b');
    });

    it('runs the forced read when the read in flight fails', async () => {
      const { $, calls, state } = fakeDollar();
      await draw($, 'msg_B-t0');
      calls.timers.length = 0;
      vi.setSystemTime(Date.now() + 3000);

      const statStarted = deferred();
      const failStat = deferred();
      const stat = $.fs.stat;
      let defer = true;
      $.fs.stat = async () => {
        if (defer) {
          defer = false;
          statStarted.resolve();
          await failStat.promise;
        }
        return stat();
      };

      const pending = draw($, 'msg_C-t0');
      await statStarted.promise;
      state.transcript += `\n${line('assistant', 'msg_B', 'b0b0b0b1-0000', [{ type: 'text', text: 'late' }])}`;
      const turn = hooks['turn.complete']($, 'E', async (e) => e);
      failStat.reject(new Error('EIO'));
      expect(await turn).toBe('E');
      expect(await pending).toBe('ROW');
      expect(calls.reads).toBe(2);
      expect(calls.invalidate).toBe(1);
      expect(tagOf(await draw($, 'msg_B-t0'))).toBe('#b0b0b0b');
    });

    it('does not read again for another missing row within the read gap', async () => {
      const { $, calls } = fakeDollar();
      await draw($, 'msg_OLD-t0');
      await draw($, 'msg_OTHER-t0');
      expect(calls.reads).toBe(1);
      expect(calls.timers).toHaveLength(2);
    });

    it('gets its id when the transcript has it, while another row is still missing', async () => {
      const { $, calls, state } = fakeDollar();
      await Promise.all([draw($, 'msg_OLD-t0'), draw($, 'msg_B-t0')]);
      expect(calls.timers).toHaveLength(2);
      state.transcript += `\n${line('assistant', 'msg_B', 'b0b0b0b1-0000', [{ type: 'text', text: 'late' }])}`;
      await drainTimers(calls);
      expect(calls.invalidate).toBe(1);
      expect(tagOf(await draw($, 'msg_B-t0'))).toBe('#b0b0b0b');
    });
  });

  it.each([
    ['OMC_MESSAGE_REF is not set', { OMC_MESSAGE_REF: undefined }],
    ['DISABLE_OMC=1', { DISABLE_OMC: '1' }],
    ['DISABLE_OMC=true', { DISABLE_OMC: 'true' }],
    ['OMC_SKIP_HOOKS has message-ref', { OMC_SKIP_HOOKS: 'foo, message-ref' }],
    ['OMC_SKIP_HOOKS has skill-injector', { OMC_SKIP_HOOKS: 'skill-injector' }],
  ])('draws nothing and adds no command when %s, also for rows drawn at once', async (_name, env) => {
    const { $, calls } = fakeDollar({ env });
    expect(await Promise.all([draw($, 'msg_A-t0'), draw($, 'msg_A-t0')])).toEqual(['ROW', 'ROW']);
    await hooks['session.start']($, {}, async () => {});
    expect(calls.commands).toEqual([]);
    expect(calls.reads).toBe(0);
  });
});
