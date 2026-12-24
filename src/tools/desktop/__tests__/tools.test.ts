import { describe, expect, it } from 'vitest';
import { buildDesktopTools } from '../tools.js';
import { DesktopRevisionEngine } from '../revision.js';
import { DesktopError, type ActRequest, type DesktopBackend, type SnapshotNode, type WindowSnapshot } from '../types.js';
import { zodToJsonSchema } from '../../zod-json-schema.js';

const ROOT = { owner: ':1.1', path: '/window' };

function node(path: string, name: string, extra: Partial<SnapshotNode> = {}): SnapshotNode {
  return {
    identity: { owner: ':1.1', path },
    parent: null,
    role: 'push button',
    name,
    actions: ['click'],
    states: ['showing'],
    ...extra,
  };
}

/** Save button (n1) and Name field (n2), the tree of the acceptance scenario. */
function tree(saveName = 'Save'): SnapshotNode[] {
  return [node('/n1', saveName), node('/n2', 'Name', { role: 'text', states: ['showing', 'focusable'] })];
}

/** A fake backend: the tree it returns is set by the test, and it counts the actions it was asked to perform. */
function fakeBackend(initial: SnapshotNode[], acts: ActRequest[]) {
  let nodes = initial;
  let root = ROOT;
  let failure: DesktopError | undefined;
  const depths: Array<number | undefined> = [];
  const backend: DesktopBackend = {
    async snapshot(_window: string, maxDepth?: number): Promise<WindowSnapshot> {
      depths.push(maxDepth);
      if (failure) throw failure;
      return { root, complete: true, nodes };
    },
    async act(request: ActRequest): Promise<void> {
      if (failure) throw failure;
      acts.push(request);
    },
  };
  return {
    backend,
    depths,
    setNodes: (next: SnapshotNode[]) => {
      nodes = next;
    },
    setRoot: (next: typeof ROOT) => {
      root = next;
    },
    fail: (error: DesktopError | undefined) => {
      failure = error;
    },
  };
}

function setup(initial: SnapshotNode[] = tree()) {
  const acts: ActRequest[] = [];
  const fake = fakeBackend(initial, acts);
  const engine = new DesktopRevisionEngine();
  const [observe, act] = buildDesktopTools({ backend: () => fake.backend, engine });
  const run = (tool: typeof observe | typeof act, args: Record<string, unknown>) =>
    (tool.handler as (a: unknown) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>)(args);
  const parse = (result: { content: Array<{ text: string }> }) => JSON.parse(result.content[0].text);
  return { fake, acts, observe: (args: Record<string, unknown>) => run(observe, args), act: (args: Record<string, unknown>) => run(act, args), parse };
}

describe('desktop_observe and desktop_act', () => {
  it('follows the acceptance scenario: full, then a diff on rename, then no_change', async () => {
    const t = setup();
    const first = t.parse(await t.observe({ window: 'W' }));
    expect(first).toMatchObject({ mode: 'full', revision: 1, reason: 'first_observation' });
    expect(first.nodes.map((n: { id: string }) => n.id)).toEqual(['b1', 'b2']);

    t.fake.setNodes(tree('Save as'));
    const renamed = t.parse(await t.observe({ window: 'W' }));
    expect(renamed).toMatchObject({ mode: 'diff', revision: 2, order: ['b1', 'b2'] });
    expect(renamed.set.map((n: { id: string; name: string }) => [n.id, n.name])).toEqual([['b1', 'Save as']]);

    expect(t.parse(await t.observe({ window: 'W' }))).toEqual({ mode: 'no_change', revision: 2 });
  });

  it('refuses an action with the token of a removed element before it reaches the system', async () => {
    const t = setup();
    const first = t.parse(await t.observe({ window: 'W' }));
    const saveToken = first.nodes.find((n: { id: string }) => n.id === 'b1').token;

    t.fake.setNodes([node('/n2', 'Name', { role: 'text', states: ['showing', 'focusable'] })]);
    await t.observe({ window: 'W' });

    const refused = t.parse(await t.act({ token: saveToken, action: 'invoke' }));
    expect(refused).toMatchObject({ error: 'element_stale' });
    expect(t.acts).toHaveLength(0);
  });

  it('performs an action on a current token and returns a confirmation, not an observation', async () => {
    const t = setup();
    const first = t.parse(await t.observe({ window: 'W' }));
    const saveToken = first.nodes.find((n: { id: string }) => n.id === 'b1').token;

    const done = t.parse(await t.act({ token: saveToken, action: 'invoke' }));
    expect(done).toEqual({ ok: true, action: 'invoke', target: { role: 'push button', name: 'Save' } });
    expect(t.acts).toHaveLength(1);
    expect(t.acts[0]).toMatchObject({ identity: { owner: ':1.1', path: '/n1' }, role: 'push button', name: 'Save', foreground: false });
  });

  it('sends the full tree with diff_not_smaller when every node changed', async () => {
    const t = setup();
    await t.observe({ window: 'W' });
    t.fake.setNodes([node('/n1', 'A'), node('/n2', 'B', { role: 'text' })]);
    expect(t.parse(await t.observe({ window: 'W' }))).toMatchObject({ mode: 'full', reason: 'diff_not_smaller' });
  });

  it('sends the full tree with lineage_changed when another owner now has the same window path', async () => {
    const t = setup();
    await t.observe({ window: 'W' });
    t.fake.setRoot({ owner: ':1.9', path: '/window' });
    expect(t.parse(await t.observe({ window: 'W' }))).toMatchObject({ mode: 'full', reason: 'lineage_changed' });
  });

  it('refuses set_text with no text argument, before resolving the token, with invalid_arguments', async () => {
    const t = setup();
    const first = t.parse(await t.observe({ window: 'W' }));
    const nameToken = first.nodes.find((n: { id: string }) => n.id === 'b2').token;
    const result = await t.act({ token: nameToken, action: 'set_text' });
    expect(result.isError).toBe(true);
    expect(t.parse(result)).toMatchObject({ error: 'invalid_arguments' });
    expect(t.acts).toHaveLength(0);
  });

  it('refuses set_text text past the 4000-character schema limit before resolving the token or calling the backend', async () => {
    const t = setup();
    const first = t.parse(await t.observe({ window: 'W' }));
    const token = first.nodes.find((n: { id: string }) => n.id === 'b2').token;
    const result = await t.act({ token, action: 'set_text', text: 'x'.repeat(4001) });
    expect(result.isError).toBe(true);
    expect(t.parse(result)).toMatchObject({ error: 'invalid_arguments' });
    expect(t.acts).toHaveLength(0);
  });

  it('passes the backend error code through: no_focused_text_input from the system is returned as it is', async () => {
    const t = setup();
    const first = t.parse(await t.observe({ window: 'W' }));
    const nameToken = first.nodes.find((n: { id: string }) => n.id === 'b2').token;
    t.fake.fail(new DesktopError('no_focused_text_input', 'The text field did not take focus.'));
    const result = await t.act({ token: nameToken, action: 'set_text', text: 'x' });
    expect(result.isError).toBe(true);
    expect(t.parse(result)).toMatchObject({ error: 'no_focused_text_input' });
  });

  it('turns a backend that is not available into backend_unavailable, and rethrows anything else', async () => {
    const t = setup();
    t.fake.fail(new DesktopError('backend_unavailable', 'python3 is not available.'));
    expect(t.parse(await t.observe({ window: 'W' }))).toMatchObject({ error: 'backend_unavailable' });

    t.fake.fail(undefined);
    const broken = fakeBackend([], []);
    broken.backend.snapshot = async () => {
      throw new TypeError('bug');
    };
    const [observe] = buildDesktopTools({ backend: () => broken.backend, engine: new DesktopRevisionEngine() });
    await expect(
      (observe.handler as (a: unknown) => Promise<unknown>)({ window: 'W' }),
    ).rejects.toThrow('bug');
  });

  it('tells the caller that a text was cut at the helper limit, and leaves the flag off a text that was not cut', async () => {
    const t = setup([
      node('/n1', 'Save'),
      node('/n2', 'Body', { role: 'text', states: ['showing', 'focusable', 'editable'], text: 'a'.repeat(1000), textTruncated: true }),
    ]);
    const first = t.parse(await t.observe({ window: 'W' }));
    const byId = (id: string) => first.nodes.find((n: { id: string }) => n.id === id);
    expect(byId('b2')).toMatchObject({ text: 'a'.repeat(1000), textTruncated: true });
    expect(byId('b1')).not.toHaveProperty('textTruncated');
  });

  it('keeps each description within 4096 characters and each input schema within 4096 bytes of JSON', () => {
    const [observe, act] = buildDesktopTools({ backend: () => fakeBackend([], []).backend, engine: new DesktopRevisionEngine() });
    for (const tool of [observe, act]) {
      expect(tool.description.length, tool.name).toBeLessThanOrEqual(4096);
      expect(JSON.stringify(zodToJsonSchema(tool.schema)).length, tool.name).toBeLessThanOrEqual(4096);
    }
  });

  it('states what the token check covers: the last observation, and key input goes to the focused window', () => {
    const [, act] = buildDesktopTools({ backend: () => fakeBackend([], []).backend, engine: new DesktopRevisionEngine() });
    expect(act.description).toContain('last observation');
    expect(act.description).toContain('focused window');
  });

  it('declares the tools in the desktop category with the hints that match what they do', () => {
    const [observe, act] = buildDesktopTools({ backend: () => fakeBackend([], []).backend, engine: new DesktopRevisionEngine() });
    expect(observe).toMatchObject({ name: 'desktop_observe', category: 'desktop', annotations: { readOnlyHint: true } });
    expect(act).toMatchObject({ name: 'desktop_act', category: 'desktop', annotations: { readOnlyHint: false, destructiveHint: true } });
  });
});

describe('desktop_act sends each action to the backend', () => {
  async function nameToken(t: ReturnType<typeof setup>): Promise<string> {
    const first = t.parse(await t.observe({ window: 'W' }));
    return first.nodes.find((n: { id: string }) => n.id === 'b2').token;
  }

  it('sends set_text with its text', async () => {
    const t = setup();
    expect(t.parse(await t.act({ token: await nameToken(t), action: 'set_text', text: 'hello' }))).toEqual({ ok: true, action: 'set_text', target: { role: 'text', name: 'Name' } });
    expect(t.acts[0].action).toEqual({ kind: 'set_text', text: 'hello' });
  });

  it('sends key with its keys, and refuses blank keys before the backend is called', async () => {
    const t = setup();
    const token = await nameToken(t);
    expect(t.parse(await t.act({ token, action: 'key', keys: 'ctrl+s' }))).toMatchObject({ ok: true, action: 'key' });
    expect(t.acts[0].action).toEqual({ kind: 'key', keys: 'ctrl+s' });
    const blank = await t.act({ token, action: 'key', keys: '   ' });
    expect(t.parse(blank)).toMatchObject({ error: 'invalid_arguments' });
    expect(t.acts).toHaveLength(1);
  });

  it('sends click and focus', async () => {
    const t = setup();
    const token = await nameToken(t);
    await t.act({ token, action: 'click' });
    await t.act({ token, action: 'focus' });
    expect(t.acts.map((request) => request.action)).toEqual([{ kind: 'click' }, { kind: 'focus' }]);
  });

  it('passes foreground: true to the backend', async () => {
    const t = setup();
    await t.act({ token: await nameToken(t), action: 'focus', foreground: true });
    expect(t.acts[0].foreground).toBe(true);
  });

  it('raises the window for click and key when foreground is not given, and not for focus', async () => {
    const t = setup();
    const token = await nameToken(t);
    await t.act({ token, action: 'click' });
    await t.act({ token, action: 'key', keys: 'ctrl+s' });
    await t.act({ token, action: 'focus' });
    expect(t.acts.map((request) => request.foreground)).toEqual([true, true, false]);
  });

  it('does not let foreground: false turn off the note on click and key, which act on the screen', async () => {
    const t = setup();
    const token = await nameToken(t);
    const clicked = t.parse(await t.act({ token, action: 'click', foreground: false }));
    expect(clicked).toMatchObject({ ok: true, note: expect.stringContaining('not on the element') });
    expect(t.acts[0].foreground).toBe(false);
    expect(t.parse(await t.act({ token, action: 'focus' }))).toEqual({ ok: true, action: 'focus', target: { role: 'text', name: 'Name' } });
  });

  it('passes action_unknown from the backend through, so the caller observes before it repeats the action', async () => {
    const t = setup();
    const token = await nameToken(t);
    t.fake.fail(new DesktopError('action_unknown', 'The action did not finish in 10 s and may have been applied.'));
    expect(t.parse(await t.act({ token, action: 'invoke' }))).toMatchObject({ error: 'action_unknown' });
  });

  it('sends the digest of a cut name with the action, so the helper compares the whole name', async () => {
    const t = setup([node('/h1', 'h'.repeat(200), { role: 'heading', nameTruncated: true, nameDigest: 'd1' })]);
    const first = t.parse(await t.observe({ window: 'W' }));
    await t.act({ token: first.nodes[0].token, action: 'invoke' });
    expect(t.acts[0]).toMatchObject({ name: 'h'.repeat(200), nameDigest: 'd1' });
  });
});

describe('desktop_observe size and description', () => {
  it('refuses a window whose tree is too large, and leaves the engine state untouched', async () => {
    const huge = Array.from({ length: 2000 }, (_, index) => node(`/x${index}`, 'N'.repeat(300)));
    const t = setup(huge);
    const refused = await t.observe({ window: 'W' });
    expect(refused.isError).toBe(true);
    expect(t.parse(refused)).toMatchObject({ error: 'too_large' });

    t.fake.setNodes(tree());
    expect(t.parse(await t.observe({ window: 'W' }))).toMatchObject({ mode: 'full', reason: 'first_observation' });
  });

  it('passes maxDepth to the backend, and leaves it out when the caller gives none', async () => {
    const t = setup();
    await t.observe({ window: 'W', maxDepth: 2 });
    await t.observe({ window: 'W' });
    expect(t.fake.depths).toEqual([2, undefined]);
  });

  it('refuses maxDepth 0 from the schema before calling the backend', async () => {
    const t = setup();
    const result = await t.observe({ window: 'W', maxDepth: 0 });
    expect(result.isError).toBe(true);
    expect(t.parse(result)).toMatchObject({ error: 'invalid_arguments' });
    expect(t.fake.depths).toEqual([]);
  });

  it('names maxDepth in the too_large answer as the way to narrow the observation', async () => {
    const huge = Array.from({ length: 2000 }, (_, index) => node(`/x${index}`, 'N'.repeat(300)));
    const t = setup(huge);
    const refused = t.parse(await t.observe({ window: 'W' }));
    expect(refused).toMatchObject({ error: 'too_large' });
    expect(refused.message).toContain('maxDepth');
  });

  it('says in the description what maxDepth counts and that the window is level 1', () => {
    const [observe] = buildDesktopTools({ backend: () => fakeBackend([], []).backend, engine: new DesktopRevisionEngine() });
    expect(observe.description).toContain('maxDepth');
    expect(observe.description).toContain('level 1');
  });

  it('says what complete:false means for the caller, and that tokens are for actionable elements', () => {
    const [observe] = buildDesktopTools({ backend: () => fakeBackend([], []).backend, engine: new DesktopRevisionEngine() });
    expect(observe.description).toContain('complete:false');
    expect(observe.description).toContain('focusable');
  });

  it('says that a helper which did not finish is an error, not a tree with complete:false', () => {
    const [observe] = buildDesktopTools({ backend: () => fakeBackend([], []).backend, engine: new DesktopRevisionEngine() });
    expect(observe.description).toContain('did not finish');
    expect(observe.description).toContain('backend_unavailable');
    expect(observe.description).not.toContain('or a helper that did not finish');
  });

  it('returns a window of 2000 short nodes, the most the helper sends, under the size cap', async () => {
    const many = Array.from({ length: 2000 }, (_, index) => node(`/x${index}`, `Item ${index}`, { states: ['showing', 'focusable'] }));
    const t = setup(many);
    const result = await t.observe({ window: 'W' });
    expect(result.isError).toBeUndefined();
    expect(t.parse(result)).toMatchObject({ mode: 'full', complete: true });
  });
});
