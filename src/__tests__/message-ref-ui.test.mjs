import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

globalThis.h = (tag, props, ...children) => ({ tag, props, children });
const { register } = await import('../../hooks/message-ref-ui.mjs');
const root = join(import.meta.dirname, '..', '..');

const UUID = 'a3f9c21e-1111-4222-8333-444455556666';
const line = (type, id, uuid, content) => JSON.stringify({ type, uuid, message: { id, content } });
const TRANSCRIPT = [
  line('assistant', 'msg_A', 'deadbee0-0000', [{ type: 'thinking', thinking: 'x' }]),
  line('assistant', 'msg_A', UUID, [{ type: 'text', text: 'hello' }]),
  line('user', undefined, 'ffffffff-0000', [{ type: 'text', text: 'q' }]),
].join('\n');

function handlers() {
  const out = {};
  register((event, matcher, hook) => { out[`${event}:${Object.values(matcher)[0]}`] = hook; });
  return out;
}

function fakeDollar({ env = {}, config, transcript = TRANSCRIPT } = {}) {
  const calls = { fill: [], commands: [], invalidate: 0 };
  const $ = {
    env: { get: async (name) => env[name] },
    session: { info: async () => ({ transcriptPath: '/t.jsonl' }), messages: async () => [{ role: 'assistant', text: 'hi', uuid: UUID }] },
    fs: {
      stat: async () => ({ size: transcript.length }),
      read: async (path) => {
        if (path.endsWith('.omc-config.json')) { if (config === undefined) throw new Error('ENOENT'); return JSON.stringify(config); }
        return transcript;
      },
    },
    clock: { after: () => {} },
    ui: { resolve: () => ({ Box: 'Box', Text: 'Text', Button: 'Button' }), invalidate: () => { calls.invalidate += 1; } },
    command: { register: async (c) => { calls.commands.push(c.name); } },
    prompt: { fill: async (f) => { calls.fill.push(f.text); return {}; } },
  };
  return { $, calls };
}

const tagOf = (tree) => tree?.children?.[1]?.children?.[0];

describe('message-ref UI module', () => {
  it('is reached from the plugin entry module', () => {
    expect(JSON.parse(readFileSync(join(root, 'hooks', 'hooks.json'), 'utf8')).modules).toEqual(['./index.mjs']);
    expect(readFileSync(join(root, 'hooks', 'index.mjs'), 'utf8')).toContain("from './message-ref-ui.mjs'");
  });

  it('tags a reply row with the uuid of its text entry and registers /msg-id', async () => {
    const { $, calls } = fakeDollar();
    const tree = await handlers()['ui.render:AssistantMessage']($, { requestId: 'msg_A-t0', props: { text: 'hello' } }, async () => 'ROW');
    expect(tree.children[0]).toBe('ROW');
    expect(tagOf(tree)).toBe('#a3f9c21');
    expect(calls.commands).toEqual(['msg-id']);
  });

  it('puts the id in the prompt from the right-click menu and from /msg-id', async () => {
    const { $, calls } = fakeDollar();
    const h1 = handlers();
    const button = await h1['ui.render:ContextMenu']($, { props: { row: { component: 'AssistantMessage', requestId: 'msg_A-t1' } } }, async () => 'NONE');
    expect(button.children[0]).toBe('Reply to this (#a3f9c21)');
    await button.props.onPress();
    await h1['command.run:msg-id']($, {}, async () => ({}));
    expect(calls.fill).toEqual(['#a3f9c21 ', '#a3f9c21 ']);
  });

  it('adds no second tag to a row another copy already tagged', async () => {
    const { $ } = fakeDollar();
    const tagged = { tag: 'Box', props: {}, children: ['ROW', { tag: 'Text', props: { dimColor: true }, children: ['#a3f9c21'] }] };
    expect(await handlers()['ui.render:AssistantMessage']($, { requestId: 'msg_A-t0', props: { text: 'hello' } }, async () => tagged)).toBe(tagged);
  });

  it('leaves other rows alone', async () => {
    const { $ } = fakeDollar();
    const h1 = handlers();
    expect(await h1['ui.render:AssistantMessage']($, { requestId: 'not-a-message', props: { text: 'x' } }, async () => 'ROW')).toBe('ROW');
    expect(await h1['ui.render:ContextMenu']($, { props: { row: { component: 'UserMessage', requestId: 'msg_A-t0' } } }, async () => 'NONE')).toBe('NONE');
  });

  it.each([
    ['DISABLE_OMC=1', { env: { DISABLE_OMC: '1' } }],
    ['OMC_SKIP_HOOKS', { env: { OMC_SKIP_HOOKS: 'foo, message-ref' } }],
    ['messageRefEnabled false', { env: { CLAUDE_CONFIG_DIR: '/c' }, config: { messageRefEnabled: false } }],
  ])('draws nothing when switched off with %s', async (name, setup) => {
    vi.resetModules();
    const fresh = await import('../../hooks/message-ref-ui.mjs');
    const hooks = {};
    fresh.register((event, matcher, hook) => { hooks[`${event}:${Object.values(matcher)[0]}`] = hook; });
    const { $, calls } = fakeDollar(setup);
    expect(await hooks['ui.render:AssistantMessage']($, { requestId: 'msg_A-t0', props: { text: 'hello' } }, async () => 'ROW')).toBe('ROW');
    expect(calls.commands).toEqual([]);
  });
});
