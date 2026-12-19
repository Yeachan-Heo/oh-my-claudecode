import { describe, expect, it } from 'vitest';
import { magicEditCall, registerMagicTool } from '../../scripts/lib/magic-edit.mjs';

const TOOL = 'mcp__oh-my-claudecode__magic_edit';

function fakeHost({ env = {}, files = {}, replies = [] } = {}) {
  const writes = [];
  const asked = [];
  const registered = [];
  const $ = {
    env: { get: async (name) => env[name] },
    fs: {
      read: async (path) => {
        if (!(path in files)) throw new Error('ENOENT');
        return files[path];
      },
      write: async (path, text) => {
        writes.push([path, text]);
        files[path] = text;
      },
    },
    model: {
      complete: async (request) => {
        asked.push(request);
        return { isAnswered: true, text: replies.shift() ?? 'CANNOT: no more replies' };
      },
    },
    tool: { register: (definition) => registered.push(definition) },
  };
  return { $, writes, asked, registered, files };
}

const call = (input) => ({ tool: TOOL, input: { path: 'a.txt', description: 'change two to 2', ...input } });
const ON = { OMC_MAGIC_EDIT: '1' };

describe('magic_edit switch', () => {
  it('registers the tool only with OMC_MAGIC_EDIT=1', async () => {
    const off = fakeHost({ env: {} });
    expect(await registerMagicTool(off.$)).toBe(false);
    expect(off.registered).toHaveLength(0);
    const on = fakeHost({ env: ON });
    expect(await registerMagicTool(on.$)).toBe(true);
    expect(on.registered.map((d) => d.name)).toEqual(['magic_edit']);
  });

  it('passes the event on when the switch is off, and reads and asks nothing', async () => {
    const host = fakeHost({ env: {}, files: { 'a.txt': 'one\ntwo\n' } });
    const result = await magicEditCall(host.$, call(), async (e) => ({ passed: e.tool }));
    expect(result).toEqual({ passed: TOOL });
    expect(host.asked).toHaveLength(0);
    expect(host.writes).toHaveLength(0);
  });
});

describe('magic_edit rounds', () => {
  it('applies a reply that matches once in the second round and writes the file', async () => {
    const host = fakeHost({
      env: ON,
      files: { 'a.txt': 'one\ntwo\n' },
      replies: [
        '[{"old_string":"three","new_string":"3"}]',
        '[{"old_string":"two","new_string":"2"}]',
      ],
    });
    const result = await magicEditCall(host.$, call(), async () => null);
    expect(host.asked).toHaveLength(2);
    expect(host.writes).toEqual([['a.txt', 'one\n2\n']]);
    expect(result.isError).toBe(false);
  });

  it('writes nothing when the model answers CANNOT', async () => {
    const host = fakeHost({ env: ON, files: { 'a.txt': 'one\ntwo\n' }, replies: ['CANNOT: the file has no two'] });
    const result = await magicEditCall(host.$, call(), async () => null);
    expect(host.asked).toHaveLength(1);
    expect(host.writes).toHaveLength(0);
    expect(result.text).toContain('CANNOT: the file has no two');
  });

  it('stops after three rounds and writes nothing, with no fourth call', async () => {
    const wrong = '[{"old_string":"missing","new_string":"x"}]';
    const host = fakeHost({ env: ON, files: { 'a.txt': 'one\ntwo\n' }, replies: [wrong, wrong, wrong, wrong] });
    const result = await magicEditCall(host.$, call(), async () => null);
    expect(host.asked).toHaveLength(3);
    expect(host.writes).toHaveLength(0);
    expect(result.isError).toBe(true);
  });

  it('refuses a path that leaves the project', async () => {
    const host = fakeHost({ env: ON, files: { '/etc/hostname': 'x\n' }, replies: ['DONE'] });
    const result = await magicEditCall(host.$, call({ path: '/etc/hostname' }), async () => null);
    expect(result.isError).toBe(true);
    expect(host.asked).toHaveLength(0);
  });
});
