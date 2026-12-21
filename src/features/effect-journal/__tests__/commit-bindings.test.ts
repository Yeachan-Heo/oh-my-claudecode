/**
 * effect_commit binding normalization and owner-resolution validation regressions.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { canonicalJson, effectCommit, resolveEffectByOwner } from '../commit.js';
import { beginEffect, readEffectRecord, sha256Hex } from '../journal.js';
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

describe('effect_commit bindings and owner validation', () => {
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

  it('returns invalid_input from owner resolution for a lone-surrogate effect id', () => {
    const c = freshCase();
    expect(
      resolveEffectByOwner({ stateDir: c.stateDir, effectId: '\ud800', decision: 'accepted', stdinIsTTY: true }),
    ).toMatchObject({ ok: false, error: 'invalid_input' });
  });

  it('refuses owner settlement of an intent record with a structured error', () => {
    const c = freshCase();
    const bindingSha256 = sha256Hex(canonicalJson({ effect_kind: 'release', args: { tag: 'v1' }, session_id: 'session-1' }));
    expect(beginEffect({ stateDir: c.stateDir, scope: 'release', key: 'e36', bindingSha256 }).status).toBe('created');

    expect(
      resolveEffectByOwner({ stateDir: c.stateDir, effectId: 'e36', decision: 'rejected', stdinIsTTY: true }),
    ).toMatchObject({ ok: false, error: 'effect_not_dispatched' });
    expect(readEffectRecord(c.stateDir, 'release', 'e36')?.state).toBe('intent');
  });

  it('hashes the same normalized JSON that is sent for nested non-plain values', async () => {
    const c = freshCase();
    const input = { effect_kind: 'release', effect_id: 'e19', args: { when: new Date('2026-01-01T00:00:00.000Z') } };
    expect(await effectCommit(input, c.options())).toMatchObject({ ok: true, decision: 'accepted' });
    expect(await effectCommit(input, c.options())).toMatchObject({ ok: true, decision: 'accepted', replayed: true });

    const conflict = await effectCommit(
      { ...input, args: { when: new Date('2026-02-02T00:00:00.000Z') } },
      c.options(),
    );
    expect(conflict).toMatchObject({ ok: false, error: 'binding_conflict' });
    expect(callCounts(c).accept).toBe(1);
  });

  it('preserves an own __proto__ key in the binding hash', async () => {
    const c = freshCase();
    const first = {
      effect_kind: 'release',
      effect_id: 'e35',
      args: JSON.parse('{"tag":"v1","__proto__":{"target":"one"}}') as Record<string, unknown>,
    };
    const second = {
      effect_kind: 'release',
      effect_id: 'e35',
      args: JSON.parse('{"tag":"v1","__proto__":{"target":"two"}}') as Record<string, unknown>,
    };

    expect(await effectCommit(first, c.options())).toMatchObject({ ok: true, decision: 'accepted' });
    expect(await effectCommit(second, c.options())).toMatchObject({ ok: false, error: 'binding_conflict' });
    expect(callCounts(c).accept).toBe(1);
  });

  it('replays after reordering keys inside objects nested in argument arrays', async () => {
    const c = freshCase();
    const first = { effect_kind: 'release', effect_id: 'e28', args: { items: [{ a: 1, b: 2 }] } };
    const reordered = { effect_kind: 'release', effect_id: 'e28', args: { items: [{ b: 2, a: 1 }] } };

    expect(await effectCommit(first, c.options())).toMatchObject({ ok: true, decision: 'accepted', replayed: false });
    expect(await effectCommit(reordered, c.options())).toMatchObject({ ok: true, decision: 'accepted', replayed: true });
    expect(callCounts(c)).toEqual({ describe: 0, accept: 1, query: 0 });
  });

  it('stores the provider receipt and never the argument payload', async () => {
    const c = freshCase();
    await effectCommit({ ...RELEASE_INPUT, effect_id: 'e9', args: { tag: 'v1', body: 'secret-payload' } }, c.options());
    const record = readEffectRecord(c.stateDir, 'release', 'e9');
    expect(record).toMatchObject({
      state: 'accepted',
      receipt: { receipt_id: 'r-e9', decision: 'accepted', source: 'provider' },
    });
    expect(JSON.stringify(record)).not.toContain('secret-payload');
  });
});
