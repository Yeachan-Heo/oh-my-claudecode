import { describe, expect, it } from 'vitest';
import { DesktopRevisionEngine, makeDiff, type ObservationResult, type ViewDiff } from '../revision.js';
import { DesktopError, type SnapshotNode, type WindowSnapshot } from '../types.js';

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

function snapshot(nodes: SnapshotNode[], extra: Partial<WindowSnapshot> = {}): WindowSnapshot {
  return { root: ROOT, complete: true, nodes, ...extra };
}

/** Save button (n1) and Name field (n2): the tree of the first scenarios. */
function tree(saveName = 'Save', nameText?: string): SnapshotNode[] {
  return [
    node('/n1', saveName),
    node('/n2', 'Name', { role: 'text', states: ['showing', 'focusable'], text: nameText }),
  ];
}

function nameOnly(): SnapshotNode[] {
  return [node('/n2', 'Name', { role: 'text', states: ['showing', 'focusable'] })];
}

/** The error code thrown by fn, or undefined when it does not throw a DesktopError. */
function errorCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return error instanceof DesktopError ? error.code : undefined;
  }
  return undefined;
}

function tokenOf(result: ObservationResult, id: string): string {
  const nodes = result.mode === 'full' ? result.nodes : result.mode === 'diff' ? result.set : [];
  const found = nodes.find((candidate) => candidate.id === id);
  if (found?.token === undefined) throw new Error(`no token for ${id}`);
  return found.token;
}

describe('DesktopRevisionEngine', () => {
  it('returns the full tree on the first observation, with ids in tree order and a token per element', () => {
    const engine = new DesktopRevisionEngine();
    const result = engine.observe('W', snapshot(tree()));
    expect(result).toMatchObject({ mode: 'full', revision: 1, reason: 'first_observation', complete: true });
    if (result.mode !== 'full') throw new Error('expected full');
    expect(result.nodes.map((n) => n.id)).toEqual(['b1', 'b2']);
    expect(result.nodes.every((n) => typeof n.token === 'string')).toBe(true);
  });

  it('returns no_change when nothing differs from the last observation', () => {
    const engine = new DesktopRevisionEngine();
    engine.observe('W', snapshot(tree()));
    expect(engine.observe('W', snapshot(tree()))).toEqual({ mode: 'no_change', revision: 1 });
  });

  it('returns a diff with only the changed element, and keeps the token of the unchanged one', () => {
    const engine = new DesktopRevisionEngine();
    const first = engine.observe('W', snapshot(tree()));
    const nameToken = tokenOf(first, 'b2');

    const result = engine.observe('W', snapshot(tree('Save as')));
    expect(result).toMatchObject({ mode: 'diff', revision: 2, baseRevision: 1, order: ['b1', 'b2'], remove: [] });
    if (result.mode !== 'diff') throw new Error('expected diff');
    expect(result.set.map((n) => [n.id, n.name])).toEqual([['b1', 'Save as']]);
    expect(engine.resolveToken(nameToken)).toMatchObject({ id: 'b2', name: 'Name', role: 'text' });
  });

  it('moves a window cache and its tokens to a new title by native identity, invalidating changed elements', () => {
    const engine = new DesktopRevisionEngine();
    const first = engine.observe('Old title', snapshot(tree()));
    const saveToken = tokenOf(first, 'b1');
    const nameToken = tokenOf(first, 'b2');

    const renamed = engine.observe('New title', snapshot(tree('Save as')));
    expect(renamed).toMatchObject({ mode: 'diff', revision: 2, baseRevision: 1 });
    expect(errorCode(() => engine.resolveToken(saveToken))).toBe('element_stale');
    expect(engine.resolveToken(nameToken)).toMatchObject({ id: 'b2', name: 'Name' });
    const fresh = tokenOf(renamed, 'b1');
    expect(engine.resolveToken(fresh)).toMatchObject({ id: 'b1', name: 'Save as' });
  });

  it('rejects the token of an element whose revision changed, and accepts the new one', () => {
    const engine = new DesktopRevisionEngine();
    const oldToken = tokenOf(engine.observe('W', snapshot(tree())), 'b1');
    const newToken = tokenOf(engine.observe('W', snapshot(tree('Save as'))), 'b1');
    expect(errorCode(() => engine.resolveToken(oldToken))).toBe('element_stale');
    expect(engine.resolveToken(newToken)).toMatchObject({ id: 'b1', name: 'Save as' });
  });

  it('reports a removed element as a removal and rejects its token', () => {
    const engine = new DesktopRevisionEngine();
    const saveToken = tokenOf(engine.observe('W', snapshot(tree())), 'b1');
    const result = engine.observe('W', snapshot(nameOnly()));
    expect(result).toMatchObject({ mode: 'diff', order: ['b2'], set: [], remove: ['b1'] });
    expect(errorCode(() => engine.resolveToken(saveToken))).toBe('element_stale');
  });

  it('gives an element at a new position a new id, so the token of the old position is stale', () => {
    const engine = new DesktopRevisionEngine();
    const field = node('0/0/1', 'Name', { role: 'text', states: ['showing', 'focusable'] });
    const oldToken = tokenOf(engine.observe('W', snapshot([node('0/0/0', 'Save'), field])), 'b1');
    // The Save button is rebuilt one place lower: its path is new, so its id is new.
    const result = engine.observe('W', snapshot([field, node('0/0/2', 'Save')]));
    expect(result).toMatchObject({ mode: 'diff', order: ['b2', 'b3'], remove: ['b1'] });
    expect(errorCode(() => engine.resolveToken(oldToken))).toBe('element_stale');
  });

  it('answers with a diff that has the new order and no changed nodes when only the order changed', () => {
    const engine = new DesktopRevisionEngine();
    engine.observe('W', snapshot(tree()));
    const [save, name] = tree();
    const result = engine.observe('W', snapshot([name, save]));
    expect(result).toMatchObject({ mode: 'diff', order: ['b2', 'b1'], set: [], remove: [] });
  });

  it('sends the full tree with diff_not_smaller when every node changed', () => {
    const engine = new DesktopRevisionEngine();
    engine.observe('W', snapshot(tree()));
    const result = engine.observe('W', snapshot(tree('Save as', 'x')));
    expect(result).toMatchObject({ mode: 'full', revision: 2, reason: 'diff_not_smaller', complete: true });
  });

  it('sends the full tree with lineage_changed when the root has another owner at the same path', () => {
    const engine = new DesktopRevisionEngine();
    engine.observe('W', snapshot(tree()));
    const result = engine.observe('W', snapshot(tree(), { root: { owner: ':1.9', path: '/window' } }));
    expect(result).toMatchObject({ mode: 'full', reason: 'lineage_changed' });
  });

  it('sends a partial tree with capture_incomplete, issues no tokens, and asks for a full tree next time', () => {
    const engine = new DesktopRevisionEngine();
    engine.observe('W', snapshot(tree()));
    const partial = engine.observe('W', snapshot(tree('Save as'), { complete: false }));
    expect(partial).toMatchObject({ mode: 'full', reason: 'capture_incomplete', complete: false });
    if (partial.mode !== 'full') throw new Error('expected full');
    expect(partial.nodes.every((n) => n.token === undefined)).toBe(true);

    expect(engine.observe('W', snapshot(tree('Save as')))).toMatchObject({
      mode: 'full',
      reason: 'base_missing',
      complete: true,
    });
  });

  it('sends base_missing when the tree of a window was dropped to keep the store small', () => {
    const engine = new DesktopRevisionEngine({ maxWindows: 1 });
    expect(engine.observe('A', snapshot(tree()))).toMatchObject({ reason: 'first_observation' });
    expect(engine.observe('B', snapshot(tree(), { root: { owner: ':1.1', path: '/other' } }))).toMatchObject({ reason: 'first_observation' });
    expect(engine.observe('A', snapshot(tree()))).toMatchObject({ mode: 'full', reason: 'base_missing' });
  });

  it('sends the full tree with replay_failed when the diff does not replay to the new tree', () => {
    const dropsChanges = (base: Parameters<typeof makeDiff>[0], next: Parameters<typeof makeDiff>[1]): ViewDiff => ({
      ...makeDiff(base, next),
      set: [],
    });
    const engine = new DesktopRevisionEngine({ makeDiff: dropsChanges });
    engine.observe('W', snapshot(tree()));
    expect(engine.observe('W', snapshot(tree('Save as')))).toMatchObject({ mode: 'full', reason: 'replay_failed' });
  });

  it('carries a text cut at the helper limit into the observation, and leaves the flag off the other nodes', () => {
    const engine = new DesktopRevisionEngine();
    const result = engine.observe(
      'W',
      snapshot([node('/n1', 'Save'), node('/n2', 'Body', { role: 'text', text: 'a'.repeat(1000), textTruncated: true })]),
    );
    if (result.mode !== 'full') throw new Error('expected full');
    expect(result.nodes[1]).toMatchObject({ id: 'b2', text: 'a'.repeat(1000), textTruncated: true });
    expect(result.nodes[0]).not.toHaveProperty('textTruncated');
  });

  it('reports a change past the helper name cut, because the digest of the whole name changed', () => {
    const engine = new DesktopRevisionEngine();
    const cut = (digest: string) => node('/h1', 'h'.repeat(200), { role: 'heading', nameTruncated: true, nameDigest: digest });
    engine.observe('W', snapshot([cut('d1')]));
    const changed = engine.observe('W', snapshot([cut('d2')]));
    expect(changed.mode).not.toBe('no_change');
    expect(engine.observe('W', snapshot([cut('d2')]))).toEqual({ mode: 'no_change', revision: changed.revision });
  });

  it('sees a change of the cut flag alone, when the first 1000 characters did not change', () => {
    const engine = new DesktopRevisionEngine();
    engine.observe('W', snapshot([node('/n1', 'Save'), node('/n2', 'Body', { role: 'text', text: 'a'.repeat(1000) })]));
    const result = engine.observe(
      'W',
      snapshot([node('/n1', 'Save'), node('/n2', 'Body', { role: 'text', text: 'a'.repeat(1000), textTruncated: true })]),
    );
    expect(result).toMatchObject({ mode: 'diff', revision: 2, order: ['b1', 'b2'], remove: [] });
    if (result.mode !== 'diff') throw new Error('expected diff');
    expect(result.set).toMatchObject([{ id: 'b2', textTruncated: true }]);
  });

  it('gives the resolved token the digest of the whole name when the observation cut it', () => {
    const engine = new DesktopRevisionEngine();
    const result = engine.observe('W', snapshot([node('/h1', 'h'.repeat(200), { role: 'heading', nameTruncated: true, nameDigest: 'd1' })]));
    const token = result.mode === 'full' ? result.nodes[0].token ?? '' : '';
    expect(engine.resolveToken(token)).toMatchObject({ role: 'heading', name: 'h'.repeat(200), nameDigest: 'd1' });
  });

  it('rejects a token that was never issued', () => {
    const engine = new DesktopRevisionEngine();
    expect(errorCode(() => engine.resolveToken('not-issued'))).toBe('element_stale');
  });
});

describe('revision engine: tokens only for actionable nodes, and text past the cut', () => {
  it('issues a token to a node the caller can act on, and to a focusable field, but not to a plain label', () => {
    const engine = new DesktopRevisionEngine();
    const result = engine.observe('W', snapshot([
      node('/l1', 'Title', { role: 'label', actions: [], states: ['showing'] }),
      node('/f1', 'Log', { role: 'text', actions: [], states: ['showing', 'focusable'] }),
      node('/b1', 'OK', { role: 'push button', actions: ['click'] }),
    ]));
    expect(result.mode).toBe('full');
    const nodes = (result as Extract<ObservationResult, { mode: 'full' }>).nodes;
    expect(nodes.map((n) => [n.name, typeof n.token])).toEqual([
      ['Title', 'undefined'],
      ['Log', 'string'],
      ['OK', 'string'],
    ]);
  });

  it('reports a change past the helper text cut, because the digest of the whole text changed', () => {
    const engine = new DesktopRevisionEngine();
    const cut = (digest: string) => node('/t1', 'Body', {
      role: 'text',
      states: ['showing', 'focusable', 'editable'],
      text: 'a'.repeat(1000),
      textTruncated: true,
      textDigest: digest,
    });
    engine.observe('W', snapshot([cut('d1')]));
    const changed = engine.observe('W', snapshot([cut('d2')]));
    expect(changed.mode).not.toBe('no_change');
    expect(engine.observe('W', snapshot([cut('d2')]))).toEqual({ mode: 'no_change', revision: changed.revision });
  });

  it('keeps the token of a position whose content did not change when another element moved into it, and refuses the token of the removed one', () => {
    // Identity is the index path. Three identical rows, and the first one is removed: the row now at 0/0/0/1 has the
    // content the token of that position was issued for, so the token stays valid. desktop_act re-checks only role and
    // name, so it acts on the row that moved in. The token of the removed row (0/0/0/2) is stale.
    const rows = (paths: string[]) => paths.map((path) => node(path, 'Delete'));
    const engine = new DesktopRevisionEngine();
    const first = engine.observe('W', snapshot(rows(['0/0/0/0', '0/0/0/1', '0/0/0/2']))) as Extract<ObservationResult, { mode: 'full' }>;
    const tokenOfSecond = first.nodes[1].token!;
    const tokenOfThird = first.nodes[2].token!;
    engine.observe('W', snapshot(rows(['0/0/0/0', '0/0/0/1'])));
    expect(engine.resolveToken(tokenOfSecond)).toMatchObject({ identity: { path: '0/0/0/1' }, role: 'push button', name: 'Delete' });
    expect(errorCode(() => engine.resolveToken(tokenOfThird))).toBe('element_stale');
  });
});
