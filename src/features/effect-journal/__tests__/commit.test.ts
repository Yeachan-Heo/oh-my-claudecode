/**
 * effect_commit: the provider performs the protected effect. Tests run the provider through a Node test double on the
 * command line; no real service is called.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EffectRule } from '../../../../scripts/lib/effect-accept.mjs';
import { canonicalJson, effectCommit, resolveEffectByOwner, type EffectCommitOptions } from '../commit.js';
import { PROVIDER_TIMEOUT_MS } from '../provider.js';
import { beginEffect, readEffectRecord, sha256Hex, transitionEffect } from '../journal.js';

// Simulates another process winning a race after this caller wrote the intent record or after a refused move.
const journalHook = vi.hoisted(() => ({
  afterCreate: undefined as (() => void) | undefined,
  afterOutcomeUnknownRefusal: undefined as (() => void) | undefined,
}));
vi.mock('../journal.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../journal.js')>();
  return {
    ...actual,
    beginEffect: (input: Parameters<typeof actual.beginEffect>[0]) => {
      const result = actual.beginEffect(input);
      if (result.status === 'created') journalHook.afterCreate?.();
      return result;
    },
    transitionEffect: (input: Parameters<typeof actual.transitionEffect>[0]) => {
      try {
        return actual.transitionEffect(input);
      } catch (error) {
        if (input.to === 'outcome_unknown') journalHook.afterOutcomeUnknownRefusal?.();
        throw error;
      }
    },
  };
});

const FAKE_PROVIDER = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-provider.mjs');
const RELEASE_INPUT = { effect_kind: 'release', effect_id: 'e1', args: { tag: 'v1' } };

interface Case {
  root: string;
  stateDir: string;
  providerDir: string;
  providerCommand: string;
  options(overrides?: Partial<EffectCommitOptions>): EffectCommitOptions;
}

let cases: Case[] = [];

function freshCase(): Case {
  const root = mkdtempSync(join(tmpdir(), 'effect-commit-'));
  const stateDir = join(root, 'state');
  const providerDir = join(root, 'provider');
  mkdirSync(providerDir, { recursive: true });
  const providerCommand = `"${process.execPath}" "${FAKE_PROVIDER}" "${providerDir}"`;
  const current: Case = {
    root,
    stateDir,
    providerDir,
    providerCommand,
    options: (overrides = {}) => ({
      stateDir,
      providerCommand,
      sessionId: 'session-1',
      rules: [],
      timeoutMs: 20_000,
      ...overrides,
    }),
  };
  cases.push(current);
  return current;
}

function setMode(c: Case, mode: string): void {
  writeFileSync(join(c.providerDir, 'mode'), mode);
}

function callCounts(c: Case): Record<'describe' | 'accept' | 'query', number> {
  const counts = { describe: 0, accept: 0, query: 0 };
  if (!existsSync(join(c.providerDir, 'calls.log'))) return counts;
  for (const op of readFileSync(join(c.providerDir, 'calls.log'), 'utf8').split('\n')) {
    if (op === 'describe' || op === 'accept' || op === 'query') counts[op] += 1;
  }
  return counts;
}

function effectFileCount(c: Case, scope: string): number {
  const dir = join(c.stateDir, 'effects', scope);
  return existsSync(dir) ? readdirSync(dir).length : 0;
}

beforeEach(() => {
  cases = [];
  journalHook.afterCreate = undefined;
  journalHook.afterOutcomeUnknownRefusal = undefined;
});

afterEach(() => {
  for (const c of cases) rmSync(c.root, { recursive: true, force: true });
});

describe('effect_commit', () => {
  it('calls accept once and replays the stored receipt for the same effect and binding', async () => {
    const c = freshCase();
    const first = await effectCommit(RELEASE_INPUT, c.options());
    expect(first).toMatchObject({ ok: true, decision: 'accepted', receipt_id: 'r-e1', replayed: false });

    const second = await effectCommit(RELEASE_INPUT, c.options());
    expect(second).toMatchObject({ ok: true, decision: 'accepted', receipt_id: 'r-e1', replayed: true });
    expect(callCounts(c)).toEqual({ describe: 0, accept: 1, query: 0 });
    expect(effectFileCount(c, 'release')).toBe(1);
  });

  it('refuses the same effect_id with other arguments and calls nothing', async () => {
    const c = freshCase();
    await effectCommit(RELEASE_INPUT, c.options());
    const conflict = await effectCommit({ ...RELEASE_INPUT, args: { tag: 'v2' } }, c.options());
    expect(conflict).toMatchObject({ ok: false, error: 'binding_conflict' });
    expect(callCounts(c).accept).toBe(1);
  });

  it('preserves an owner settlement that completes before accept returns', async () => {
    const c = freshCase();
    setMode(c, 'gated_accept');
    const input = { effect_kind: 'release', effect_id: 'e43', args: { tag: 'v1' } };
    const pending = effectCommit(input, c.options());
    expect(readEffectRecord(c.stateDir, 'release', 'e43')?.state).toBe('dispatched');

    const owner = resolveEffectByOwner({
      stateDir: c.stateDir,
      effectId: 'e43',
      decision: 'rejected',
      stdinIsTTY: true,
    });
    expect(owner).toMatchObject({ ok: true, record: { state: 'rejected' } });
    writeFileSync(join(c.providerDir, 'accept-gate'), '');

    expect(await pending).toMatchObject({ ok: true, decision: 'rejected', receipt_id: null, projection: null, replayed: true });
    expect(callCounts(c)).toEqual({ describe: 0, accept: 1, query: 0 });
  });

  it('distinguishes strict and explicit guarantees for a weaker-only provider', async () => {
    const c = freshCase();
    setMode(c, 'weak_only');
    const strictRules: EffectRule[] = [{ tool: 'Bash', match: 'gh release create', effect_kind: 'release', require: 'strict' }];
    const explicitRules: EffectRule[] = [
      { tool: 'Bash', match: 'gh release create', effect_kind: 'release', require: 'explicit_no_blind_retry' },
    ];

    expect(await effectCommit(RELEASE_INPUT, c.options({ rules: strictRules }))).toMatchObject({
      ok: false,
      error: 'provider_not_qualified',
    });
    expect(callCounts(c)).toEqual({ describe: 1, accept: 0, query: 0 });
    expect(effectFileCount(c, 'release')).toBe(0);

    expect(
      await effectCommit({ ...RELEASE_INPUT, effect_id: 'e47' }, c.options({ rules: explicitRules })),
    ).toMatchObject({ ok: true, decision: 'accepted' });
    expect(callCounts(c)).toEqual({ describe: 2, accept: 1, query: 0 });
  });

  it('ignores strict rules for other effect kinds during qualification', async () => {
    const c = freshCase();
    setMode(c, 'unqualified');
    const rules: EffectRule[] = [{ tool: 'Bash', match: 'deploy', effect_kind: 'deploy', require: 'strict' }];

    expect(
      await effectCommit({ effect_kind: 'release', effect_id: 'e42', args: { tag: 'v1' } }, c.options({ rules })),
    ).toMatchObject({ ok: true, decision: 'accepted' });
    expect(callCounts(c)).toEqual({ describe: 0, accept: 1, query: 0 });
  });

  it('replays a terminal receipt after a same-binding qualification race', async () => {
    const c = freshCase();
    setMode(c, 'gated_describe');
    const rules: EffectRule[] = [{ tool: 'Bash', match: 'gh release create', effect_kind: 'release', require: 'strict' }];
    const input = { effect_kind: 'release', effect_id: 'e44', args: { tag: 'v1' } };
    const delayed = effectCommit(input, c.options({ rules }));
    const first = await effectCommit(input, c.options());
    expect(first).toMatchObject({ ok: true, decision: 'accepted', replayed: false });

    writeFileSync(join(c.providerDir, 'describe-gate'), '');
    expect(await delayed).toMatchObject({ ok: true, decision: 'accepted', receipt_id: 'r-e44', replayed: true });
    expect(callCounts(c)).toEqual({ describe: 1, accept: 1, query: 0 });
  });

  it('reports binding_conflict when another caller settles the key during qualification', async () => {
    const c = freshCase();
    setMode(c, 'gated_describe');
    const rules: EffectRule[] = [{ tool: 'Bash', match: 'gh release create', effect_kind: 'release', require: 'strict' }];
    const delayed = effectCommit(
      { effect_kind: 'release', effect_id: 'e38', args: { tag: 'v1' } },
      c.options({ rules }),
    );
    const settled = await effectCommit(
      { effect_kind: 'release', effect_id: 'e38', args: { tag: 'v2' } },
      c.options(),
    );
    expect(settled).toMatchObject({ ok: true, decision: 'accepted' });
    writeFileSync(join(c.providerDir, 'describe-gate'), '');
    expect(await delayed).toMatchObject({ ok: false, error: 'binding_conflict' });
    expect(callCounts(c)).toEqual({ describe: 1, accept: 1, query: 0 });
  });

  it('records outcome_unknown when the provider dies after its effect is written, and a retry only queries', async () => {
    const c = freshCase();
    setMode(c, 'crash_after_effect');
    const input = { effect_kind: 'release', effect_id: 'e2', args: { tag: 'v1' } };

    const lost = await effectCommit(input, c.options());
    expect(lost).toMatchObject({ ok: false, error: 'outcome_unknown' });
    expect(readEffectRecord(c.stateDir, 'release', 'e2')?.state).toBe('outcome_unknown');

    const retry = await effectCommit(input, c.options());
    expect(retry).toMatchObject({ ok: true, decision: 'accepted', receipt_id: 'r-e2', replayed: true });
    expect(callCounts(c)).toEqual({ describe: 0, accept: 1, query: 1 });
  });

  it('keeps outcome_unknown while the provider cannot be queried, with no second accept', async () => {
    const c = freshCase();
    setMode(c, 'crash_and_query_down');
    const input = { effect_kind: 'release', effect_id: 'e3', args: { tag: 'v1' } };

    expect(await effectCommit(input, c.options())).toMatchObject({ ok: false, error: 'outcome_unknown' });
    expect(await effectCommit(input, c.options())).toMatchObject({ ok: false, error: 'outcome_unknown' });
    expect(callCounts(c)).toEqual({ describe: 0, accept: 1, query: 1 });
  });

  it('records outcome_unknown when the provider hangs past the timeout, and a retry never accepts again', async () => {
    const c = freshCase();
    setMode(c, 'hang');
    const input = { effect_kind: 'release', effect_id: 'e10', args: { tag: 'v1' } };

    expect(await effectCommit(input, c.options({ timeoutMs: 300 }))).toMatchObject({ ok: false, error: 'outcome_unknown' });
    expect(readEffectRecord(c.stateDir, 'release', 'e10')?.state).toBe('outcome_unknown');

    expect(await effectCommit(input, c.options({ timeoutMs: 300 }))).toMatchObject({ ok: false, error: 'outcome_unknown' });
    expect(callCounts(c)).toEqual({ describe: 0, accept: 1, query: 1 });
  });

  it('records outcome_unknown when the provider exits 0 with output that is not JSON, and a retry never accepts again', async () => {
    const c = freshCase();
    setMode(c, 'garbage');
    const input = { effect_kind: 'release', effect_id: 'e11', args: { tag: 'v1' } };

    expect(await effectCommit(input, c.options())).toMatchObject({ ok: false, error: 'outcome_unknown' });
    expect(readEffectRecord(c.stateDir, 'release', 'e11')?.state).toBe('outcome_unknown');

    expect(await effectCommit(input, c.options())).toMatchObject({ ok: false, error: 'outcome_unknown' });
    expect(callCounts(c)).toEqual({ describe: 0, accept: 1, query: 1 });
  });

  it('records outcome_unknown when the provider exits 0 with an answer that has no receipt, and a retry never accepts again', async () => {
    const c = freshCase();
    setMode(c, 'bad_shape');
    const input = { effect_kind: 'release', effect_id: 'e12', args: { tag: 'v1' } };

    expect(await effectCommit(input, c.options())).toMatchObject({ ok: false, error: 'outcome_unknown' });
    expect(readEffectRecord(c.stateDir, 'release', 'e12')?.state).toBe('outcome_unknown');

    expect(await effectCommit(input, c.options())).toMatchObject({ ok: false, error: 'outcome_unknown' });
    expect(callCounts(c)).toEqual({ describe: 0, accept: 1, query: 1 });
  });

  it('refuses before dispatch when a strict rule meets a provider without the strict guarantee', async () => {
    const c = freshCase();
    setMode(c, 'unqualified');
    const rules: EffectRule[] = [{ tool: 'Bash', match: 'gh release create', effect_kind: 'release', require: 'strict' }];
    const out = await effectCommit({ ...RELEASE_INPUT, effect_id: 'e4' }, c.options({ rules }));
    expect(out).toMatchObject({ ok: false, error: 'provider_not_qualified' });
    expect(callCounts(c)).toEqual({ describe: 1, accept: 0, query: 0 });
    expect(readEffectRecord(c.stateDir, 'release', 'e4')).toBeUndefined();
  });

  it('dispatches under a strict rule when describe names the strict guarantee', async () => {
    const c = freshCase();
    const rules: EffectRule[] = [{ tool: 'Bash', match: 'gh release create', effect_kind: 'release', require: 'strict' }];
    const out = await effectCommit({ ...RELEASE_INPUT, effect_id: 'e5' }, c.options({ rules }));
    expect(out).toMatchObject({ ok: true, decision: 'accepted' });
    expect(callCounts(c)).toEqual({ describe: 1, accept: 1, query: 0 });
  });

  it('reports provider_not_configured without writing a record', async () => {
    const c = freshCase();
    const out = await effectCommit(RELEASE_INPUT, c.options({ providerCommand: undefined }));
    expect(out).toMatchObject({ ok: false, error: 'provider_not_configured' });
    expect(existsSync(join(c.stateDir, 'effects'))).toBe(false);
  });

  it('replays a terminal receipt without a provider command', async () => {
    const c = freshCase();
    await effectCommit(RELEASE_INPUT, c.options());
    const replay = await effectCommit(RELEASE_INPUT, c.options({ providerCommand: undefined }));
    expect(replay).toMatchObject({ ok: true, decision: 'accepted', receipt_id: 'r-e1', replayed: true });
    expect(callCounts(c)).toEqual({ describe: 0, accept: 1, query: 0 });
  });

  it('uses the default 60-second timeout when timeoutMs is omitted', async () => {
    const c = freshCase();
    const options = c.options();
    delete (options as Partial<EffectCommitOptions>).timeoutMs;
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    try {
      expect(await effectCommit(RELEASE_INPUT, options)).toMatchObject({
        ok: true,
        decision: 'accepted',
        replayed: false,
      });
      expect(timeoutSpy.mock.calls.some(([, delay]) => delay === PROVIDER_TIMEOUT_MS)).toBe(true);
    } finally {
      timeoutSpy.mockRestore();
    }
    expect(callCounts(c)).toEqual({ describe: 0, accept: 1, query: 0 });
  });

  it('rejects an empty effect_id, a bad effect_kind and array arguments as invalid_input', async () => {
    const c = freshCase();
    expect(await effectCommit({ ...RELEASE_INPUT, effect_id: '' }, c.options())).toMatchObject({ error: 'invalid_input' });
    expect(await effectCommit({ ...RELEASE_INPUT, effect_kind: 'Release Now' }, c.options())).toMatchObject({ error: 'invalid_input' });
    expect(await effectCommit({ ...RELEASE_INPUT, args: [] as unknown as Record<string, unknown> }, c.options())).toMatchObject({
      error: 'invalid_input',
    });
    expect(callCounts(c)).toEqual({ describe: 0, accept: 0, query: 0 });
  });

  it('lets only the owner settle an outcome_unknown effect, once, from a terminal', async () => {
    const c = freshCase();
    setMode(c, 'crash_and_query_down');
    const input = { effect_kind: 'release', effect_id: 'e6', args: { tag: 'v1' } };
    expect(await effectCommit(input, c.options())).toMatchObject({ error: 'outcome_unknown' });

    expect(resolveEffectByOwner({ stateDir: c.stateDir, effectId: 'e6', decision: 'rejected', stdinIsTTY: false })).toMatchObject({
      ok: false,
      error: 'owner_decision_required',
    });
    expect(resolveEffectByOwner({ stateDir: c.stateDir, effectId: 'e6', decision: 'rejected', stdinIsTTY: true })).toMatchObject({
      ok: true,
    });
    expect(readEffectRecord(c.stateDir, 'release', 'e6')).toMatchObject({
      state: 'rejected',
      receipt: { decision: 'rejected', source: 'owner' },
    });
    expect(resolveEffectByOwner({ stateDir: c.stateDir, effectId: 'e6', decision: 'accepted', stdinIsTTY: true })).toMatchObject({
      ok: false,
      error: 'effect_already_settled',
    });
    expect(resolveEffectByOwner({ stateDir: c.stateDir, effectId: 'missing', decision: 'accepted', stdinIsTTY: true })).toMatchObject({
      ok: false,
      error: 'effect_not_found',
    });
    expect(await effectCommit(input, c.options())).toMatchObject({ ok: true, decision: 'rejected', replayed: true });
    expect(callCounts(c).accept).toBe(1);
  });

  it.each([
    ['describe_down'],
    ['describe_bad_shape'],
    ['describe_mixed_shape'],
    ['describe_null'],
    ['describe_string_readback'],
    ['unqualified'],
    ['no_readback'],
  ])(
    'refuses before dispatch when describe does not qualify the provider (%s)',
    async (mode) => {
      const c = freshCase();
      setMode(c, mode);
      const rules: EffectRule[] = [{ tool: 'Bash', match: 'gh release create', effect_kind: 'release', require: 'strict' }];
      const out = await effectCommit({ ...RELEASE_INPUT, effect_id: 'e30' }, c.options({ rules }));
      expect(out).toMatchObject({ ok: false, error: 'provider_not_qualified' });
      expect(callCounts(c)).toEqual({ describe: 1, accept: 0, query: 0 });
      expect(readEffectRecord(c.stateDir, 'release', 'e30')).toBeUndefined();
    },
  );

  it('refuses before dispatch under an explicit_no_blind_retry rule when the provider lacks that guarantee', async () => {
    const c = freshCase();
    setMode(c, 'unqualified');
    const rules: EffectRule[] = [{ tool: 'Bash', match: 'gh release create', effect_kind: 'release', require: 'explicit_no_blind_retry' }];
    expect(await effectCommit({ ...RELEASE_INPUT, effect_id: 'e31' }, c.options({ rules }))).toMatchObject({
      ok: false,
      error: 'provider_not_qualified',
    });
    expect(callCounts(c)).toEqual({ describe: 1, accept: 0, query: 0 });
  });

  it('dispatches under an explicit_no_blind_retry rule when describe names that guarantee', async () => {
    const c = freshCase();
    const rules: EffectRule[] = [{ tool: 'Bash', match: 'gh release create', effect_kind: 'release', require: 'explicit_no_blind_retry' }];
    expect(await effectCommit({ ...RELEASE_INPUT, effect_id: 'e32' }, c.options({ rules }))).toMatchObject({
      ok: true,
      decision: 'accepted',
    });
    expect(callCounts(c)).toEqual({ describe: 1, accept: 1, query: 0 });
  });

  it.each(['rejected', 'no_change'] as const)('stores a %s answer from accept and returns it from a query', async (decision) => {
    const c = freshCase();
    setMode(c, decision);
    expect(await effectCommit({ ...RELEASE_INPUT, effect_id: 'e33' }, c.options())).toMatchObject({
      ok: true,
      decision,
      replayed: false,
    });
    expect(readEffectRecord(c.stateDir, 'release', 'e33')?.state).toBe(decision);

    setMode(c, `crash_${decision}`);
    const input = { effect_kind: 'release', effect_id: 'e34', args: { tag: 'v1' } };
    expect(await effectCommit(input, c.options())).toMatchObject({ ok: false, error: 'outcome_unknown' });
    expect(await effectCommit(input, c.options())).toMatchObject({ ok: true, decision, replayed: true });
  });

  it('claims an intent record left by a crash before dispatch, and sends the one accept', async () => {
    const c = freshCase();
    const input = { effect_kind: 'release', effect_id: 'e13', args: { tag: 'v1' } };
    const bindingSha256 = sha256Hex(canonicalJson({ effect_kind: 'release', args: { tag: 'v1' }, session_id: 'session-1' }));
    expect(beginEffect({ stateDir: c.stateDir, scope: 'release', key: 'e13', bindingSha256 }).status).toBe('created');

    expect(await effectCommit(input, c.options())).toMatchObject({ ok: true, decision: 'accepted', replayed: false });
    expect(callCounts(c)).toEqual({ describe: 0, accept: 1, query: 0 });
    expect(readEffectRecord(c.stateDir, 'release', 'e13')?.state).toBe('accepted');
  });

  it('sends one accept when two calls for the same key run at once', async () => {
    const c = freshCase();
    const input = { effect_kind: 'release', effect_id: 'e14', args: { tag: 'v1' } };
    const [first, second] = await Promise.all([effectCommit(input, c.options()), effectCommit(input, c.options())]);
    expect(callCounts(c).accept).toBe(1);
    for (const out of [first, second]) expect(out.ok || out.error === 'outcome_unknown').toBe(true);
    expect(readEffectRecord(c.stateDir, 'release', 'e14')?.state).toBe('accepted');
  });

  it('queries without another accept when another caller moved a new record to dispatched', async () => {
    const c = freshCase();
    const input = { effect_kind: 'release', effect_id: 'e27', args: { tag: 'v1' } };
    const bindingSha256 = sha256Hex(canonicalJson({ effect_kind: 'release', args: { tag: 'v1' }, session_id: 'session-1' }));
    journalHook.afterCreate = () => {
      journalHook.afterCreate = undefined;
      transitionEffect({ stateDir: c.stateDir, scope: 'release', key: 'e27', bindingSha256, to: 'dispatched' });
    };

    expect(await effectCommit(input, c.options())).toMatchObject({ ok: false, error: 'outcome_unknown' });
    expect(readEffectRecord(c.stateDir, 'release', 'e27')?.state).toBe('outcome_unknown');
    expect(callCounts(c)).toEqual({ describe: 0, accept: 0, query: 1 });
  });

  it('does not send accept when another caller settled the record after it was created', async () => {
    const c = freshCase();
    const input = { effect_kind: 'release', effect_id: 'e17', args: { tag: 'v1' } };
    const bindingSha256 = sha256Hex(canonicalJson({ effect_kind: 'release', args: { tag: 'v1' }, session_id: 'session-1' }));
    journalHook.afterCreate = () => {
      journalHook.afterCreate = undefined;
      transitionEffect({ stateDir: c.stateDir, scope: 'release', key: 'e17', bindingSha256, to: 'dispatched' });
      transitionEffect({
        stateDir: c.stateDir,
        scope: 'release',
        key: 'e17',
        bindingSha256,
        to: 'accepted',
        receipt: { decision: 'accepted', receipt_id: 'r-other', projection: { tag: 'v1' }, source: 'provider' },
      });
    };

    const out = await effectCommit(input, c.options());
    expect(out).toEqual({
      ok: true,
      decision: 'accepted',
      receipt_id: 'r-other',
      projection: { tag: 'v1' },
      replayed: true,
    });
    expect(callCounts(c)).toEqual({ describe: 0, accept: 0, query: 0 });
  });

  it.each(['strict', 'explicit_no_blind_retry'] as const)(
    'requalifies the provider before claiming a surviving intent (%s)',
    async (require) => {
      const c = freshCase();
      const input = { effect_kind: 'release', effect_id: 'e15', args: { tag: 'v1' } };
      const bindingSha256 = sha256Hex(canonicalJson({ effect_kind: 'release', args: { tag: 'v1' }, session_id: 'session-1' }));
      expect(beginEffect({ stateDir: c.stateDir, scope: 'release', key: 'e15', bindingSha256 }).status).toBe('created');
      setMode(c, 'unqualified');
      const rules: EffectRule[] = [{ tool: 'Bash', match: 'gh release create', effect_kind: 'release', require }];

      expect(await effectCommit(input, c.options({ rules }))).toMatchObject({ ok: false, error: 'provider_not_qualified' });
      expect(callCounts(c)).toEqual({ describe: 1, accept: 0, query: 0 });
      expect(readEffectRecord(c.stateDir, 'release', 'e15')?.state).toBe('intent');
    },
  );

  it('requalifies a surviving intent before dispatching it when the provider qualifies', async () => {
    const c = freshCase();
    const input = { effect_kind: 'release', effect_id: 'e16', args: { tag: 'v1' } };
    const bindingSha256 = sha256Hex(canonicalJson({ effect_kind: 'release', args: { tag: 'v1' }, session_id: 'session-1' }));
    expect(beginEffect({ stateDir: c.stateDir, scope: 'release', key: 'e16', bindingSha256 }).status).toBe('created');
    const rules: EffectRule[] = [{ tool: 'Bash', match: 'gh release create', effect_kind: 'release', require: 'strict' }];

    expect(await effectCommit(input, c.options({ rules }))).toMatchObject({ ok: true, decision: 'accepted', replayed: false });
    expect(callCounts(c)).toEqual({ describe: 1, accept: 1, query: 0 });
  });

  it('refuses owner settlement when the same key exists in two scopes', async () => {
    const c = freshCase();
    setMode(c, 'garbage');
    await effectCommit({ effect_kind: 'release', effect_id: 'e20', args: { tag: 'v1' } }, c.options());
    await effectCommit({ effect_kind: 'deploy', effect_id: 'e20', args: { tag: 'v1' } }, c.options());

    expect(resolveEffectByOwner({ stateDir: c.stateDir, effectId: 'e20', decision: 'accepted', stdinIsTTY: true })).toMatchObject({
      ok: false,
      error: 'effect_ambiguous',
    });
    expect(readEffectRecord(c.stateDir, 'release', 'e20')?.state).toBe('outcome_unknown');
    expect(readEffectRecord(c.stateDir, 'deploy', 'e20')?.state).toBe('outcome_unknown');
  });

  it('keeps the owner decision when a retry query answers unknown after the owner settled the effect', async () => {
    const c = freshCase();
    const input = { effect_kind: 'release', effect_id: 'e23', args: { tag: 'v1' } };
    setMode(c, 'garbage');
    expect(await effectCommit(input, c.options())).toMatchObject({ ok: false, error: 'outcome_unknown' });

    setMode(c, 'slow_query');
    const retry = effectCommit(input, c.options());
    expect(resolveEffectByOwner({ stateDir: c.stateDir, effectId: 'e23', decision: 'rejected', stdinIsTTY: true })).toMatchObject({
      ok: true,
    });
    expect(await retry).toMatchObject({ ok: true, decision: 'rejected', replayed: true });
    expect(callCounts(c)).toEqual({ describe: 0, accept: 1, query: 1 });
  });

  it('rejects identifiers outside the journal storage domain as invalid_input', async () => {
    const c = freshCase();
    await expect(effectCommit({ ...RELEASE_INPUT, effect_kind: 'con' }, c.options())).resolves.toMatchObject({
      ok: false,
      error: 'invalid_input',
    });
    await expect(effectCommit({ ...RELEASE_INPUT, effect_id: '\ud800' }, c.options())).resolves.toMatchObject({
      ok: false,
      error: 'invalid_input',
    });
    expect(callCounts(c)).toEqual({ describe: 0, accept: 0, query: 0 });
  });

  it('rejects args whose serialization is not a JSON object', async () => {
    const c = freshCase();
    for (const value of [null, [], 'text', 1]) {
      const args = { toJSON: () => value } as unknown as Record<string, unknown>;
      await expect(effectCommit({ ...RELEASE_INPUT, effect_id: 'e21', args }, c.options())).resolves.toMatchObject({
        ok: false,
        error: 'invalid_input',
      });
    }
    expect(callCounts(c)).toEqual({ describe: 0, accept: 0, query: 0 });
    expect(effectFileCount(c, 'release')).toBe(0);
  });

  it.each(['deep_projection', 'deep_projection_array', 'nonfinite_projection'])(
    'records outcome_unknown when the provider projection cannot be stored (%s)',
    async (mode) => {
      const c = freshCase();
      setMode(c, mode);
      const input = { effect_kind: 'release', effect_id: 'e22', args: { tag: 'v1' } };

      expect(await effectCommit(input, c.options())).toMatchObject({ ok: false, error: 'outcome_unknown' });
      expect(readEffectRecord(c.stateDir, 'release', 'e22')?.state).toBe('outcome_unknown');
      expect(await effectCommit(input, c.options())).toMatchObject({ ok: false, error: 'outcome_unknown' });
      expect(callCounts(c)).toEqual({ describe: 0, accept: 1, query: 1 });
    },
  );

  it('rejects args nested deeper than the input depth bound as invalid_input', async () => {
    const c = freshCase();
    let args: unknown = 1;
    for (let i = 0; i < 3_000; i += 1) args = { next: args };

    await expect(
      effectCommit({ ...RELEASE_INPUT, effect_id: 'e25', args: args as Record<string, unknown> }, c.options()),
    ).resolves.toMatchObject({ ok: false, error: 'invalid_input' });
    expect(callCounts(c)).toEqual({ describe: 0, accept: 0, query: 0 });
    expect(effectFileCount(c, 'release')).toBe(0);
  });

  it('rejects arguments that cannot be serialized as invalid_input', async () => {
    const c = freshCase();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const cases: Record<string, unknown>[] = [cyclic, { big: 1n }, { toJSON: () => undefined }];
    for (const args of cases) {
      await expect(effectCommit({ ...RELEASE_INPUT, effect_id: 'e37', args }, c.options())).resolves.toMatchObject({
        ok: false,
        error: 'invalid_input',
      });
    }
    expect(callCounts(c)).toEqual({ describe: 0, accept: 0, query: 0 });
    expect(effectFileCount(c, 'release')).toBe(0);
  });

  it('rejects args over the byte limit, including multibyte text', async () => {
    const c = freshCase();
    const cases = [
      { payload: 'x'.repeat(64 * 1024) },
      { payload: '€'.repeat(22_000) },
    ];
    for (const args of cases) {
      await expect(effectCommit({ ...RELEASE_INPUT, effect_id: 'e29', args }, c.options())).resolves.toMatchObject({
        ok: false,
        error: 'invalid_input',
      });
    }
    expect(callCounts(c)).toEqual({ describe: 0, accept: 0, query: 0 });
    expect(effectFileCount(c, 'release')).toBe(0);
  });

  it('rejects null or missing effect_id as invalid_input', async () => {
    const c = freshCase();
    const cases = [
      { effect_kind: 'release', effect_id: null, args: { tag: 'v1' } },
      { effect_kind: 'release', args: { tag: 'v1' } },
    ] as unknown as Parameters<typeof effectCommit>[0][];
    for (const input of cases) {
      await expect(effectCommit(input, c.options())).resolves.toMatchObject({ ok: false, error: 'invalid_input' });
    }
    expect(callCounts(c)).toEqual({ describe: 0, accept: 0, query: 0 });
    expect(effectFileCount(c, 'release')).toBe(0);
  });

  it('rejects an effect_id over the maximum length as invalid_input', async () => {
    const c = freshCase();
    await expect(
      effectCommit({ ...RELEASE_INPUT, effect_id: 'x'.repeat(201) }, c.options()),
    ).resolves.toMatchObject({ ok: false, error: 'invalid_input' });
    expect(callCounts(c)).toEqual({ describe: 0, accept: 0, query: 0 });
    expect(effectFileCount(c, 'release')).toBe(0);
  });

  it('records outcome_unknown when the provider emits invalid UTF-8', async () => {
    const c = freshCase();
    setMode(c, 'invalid_utf8');
    const input = { effect_kind: 'release', effect_id: 'e39', args: { tag: 'v1' } };

    expect(await effectCommit(input, c.options())).toMatchObject({ ok: false, error: 'outcome_unknown' });
    expect(readEffectRecord(c.stateDir, 'release', 'e39')?.state).toBe('outcome_unknown');
    expect(await effectCommit(input, c.options())).toMatchObject({ ok: false, error: 'outcome_unknown' });
    expect(callCounts(c)).toEqual({ describe: 0, accept: 1, query: 1 });
  });

  it('records outcome_unknown when the provider emits truncated UTF-8 at EOF', async () => {
    const c = freshCase();
    setMode(c, 'truncated_utf8');
    const input = { effect_kind: 'release', effect_id: 'e40', args: { tag: 'v1' } };

    expect(await effectCommit(input, c.options())).toMatchObject({ ok: false, error: 'outcome_unknown' });
    expect(readEffectRecord(c.stateDir, 'release', 'e40')?.state).toBe('outcome_unknown');
    expect(await effectCommit(input, c.options())).toMatchObject({ ok: false, error: 'outcome_unknown' });
    expect(callCounts(c)).toEqual({ describe: 0, accept: 1, query: 1 });
  });

  it('accepts a provider receipt with a multibyte character split across chunks', async () => {
    const c = freshCase();
    setMode(c, 'split_utf8');
    const input = { effect_kind: 'release', effect_id: 'e41', args: { tag: 'v1' } };

    expect(await effectCommit(input, c.options())).toMatchObject({
      ok: true,
      decision: 'accepted',
      receipt_id: 'r-€-e41',
      replayed: false,
    });
    expect(callCounts(c)).toEqual({ describe: 0, accept: 1, query: 0 });
  });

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

  it('replays a terminal decision settled during an unconfirmed reread', async () => {
    const c = freshCase();
    const input = { effect_kind: 'release', effect_id: 'e18', args: { tag: 'v1' } };
    setMode(c, 'garbage');
    expect(await effectCommit(input, c.options())).toMatchObject({ ok: false, error: 'outcome_unknown' });

    journalHook.afterOutcomeUnknownRefusal = () => {
      journalHook.afterOutcomeUnknownRefusal = undefined;
      transitionEffect({
        stateDir: c.stateDir,
        scope: 'release',
        key: 'e18',
        to: 'rejected',
        receipt: { decision: 'rejected', receipt_id: null, projection: null, source: 'owner' },
      });
    };

    expect(await effectCommit(input, c.options())).toMatchObject({ ok: true, decision: 'rejected', replayed: true });
    expect(readEffectRecord(c.stateDir, 'release', 'e18')?.state).toBe('rejected');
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
    expect(record).toMatchObject({ state: 'accepted', receipt: { receipt_id: 'r-e9', decision: 'accepted', source: 'provider' } });
    expect(JSON.stringify(record)).not.toContain('secret-payload');
  });
});
