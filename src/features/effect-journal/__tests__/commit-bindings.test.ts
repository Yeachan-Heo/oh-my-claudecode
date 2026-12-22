/**
 * effect_commit binding normalization regressions.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { canonicalJson, effectCommit } from '../commit.js';
import { readEffectRecord, sha256Hex } from '../journal.js';
import {
  RELEASE_INPUT,
  callCounts,
  cleanupCases,
  freshCase,
  resetCases,
  setMode,
} from './commit-test-helpers.js';

beforeEach(() => {
  resetCases();
});

afterEach(() => {
  cleanupCases();
});

describe('effect_commit bindings', () => {
  it('isolates bindings across sessions and uses a null session binding', async () => {
    const c = freshCase();
    const input = { effect_kind: 'release', effect_id: 'e48', args: { tag: 'v1' } };
    expect(await effectCommit(input, c.options())).toMatchObject({ ok: true, decision: 'accepted' });
    expect(await effectCommit(input, c.options({ sessionId: 'session-2' }))).toMatchObject({
      ok: false,
      error: 'binding_conflict',
    });

    const sessionless = { effect_kind: 'release', effect_id: 'e49', args: { tag: 'v1' } };
    expect(await effectCommit(sessionless, c.options({ sessionId: undefined }))).toMatchObject({
      ok: true,
      decision: 'accepted',
      replayed: false,
    });
    expect(readEffectRecord(c.stateDir, 'release', 'e49')?.binding_sha256).toBe(
      sha256Hex(canonicalJson({ effect_kind: 'release', args: { tag: 'v1' }, session_id: null })),
    );
    expect(await effectCommit(sessionless, c.options({ sessionId: undefined }))).toMatchObject({
      ok: true,
      decision: 'accepted',
      replayed: true,
    });
    expect(await effectCommit(sessionless, c.options({ sessionId: 'session-1' }))).toMatchObject({
      ok: false,
      error: 'binding_conflict',
    });
    expect(callCounts(c)).toEqual({ describe: 0, accept: 2, query: 0 });
  });

  it('accepts and replays nested null argument values', async () => {
    const c = freshCase();
    const input = {
      effect_kind: 'release',
      effect_id: 'e45',
      args: { target: null, nested: { value: null }, list: [null] },
    };

    expect(await effectCommit(input, c.options())).toMatchObject({ ok: true, decision: 'accepted', replayed: false });
    expect(await effectCommit(input, c.options())).toMatchObject({ ok: true, decision: 'accepted', replayed: true });
    expect(callCounts(c)).toEqual({ describe: 0, accept: 1, query: 0 });
  });

  it('accepts and replays a provider receipt with nested null projection values', async () => {
    const c = freshCase();
    setMode(c, 'null_projection');
    const input = { effect_kind: 'release', effect_id: 'e46', args: { tag: 'v1' } };

    expect(await effectCommit(input, c.options())).toMatchObject({
      ok: true,
      decision: 'accepted',
      receipt_id: 'r-e46',
      projection: { target: null, items: [null] },
      replayed: false,
    });
    expect(await effectCommit(input, c.options())).toMatchObject({
      ok: true,
      receipt_id: 'r-e46',
      projection: { target: null, items: [null] },
      replayed: true,
    });
    expect(callCounts(c)).toEqual({ describe: 0, accept: 1, query: 0 });
  });

});
