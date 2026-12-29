/**
 * effect_commit: the provider performs the protected effect. Tests run the provider through a Node test double on the
 * command line; no real service is called.
 */

import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, readFileSync, readlinkSync, utimesSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EFFECT_ACCEPT_RULES_FILE, type EffectRule } from '../../../../scripts/lib/effect-accept.mjs';
import { canonicalJson, effectCommit, type EffectCommitOptions } from '../commit.js';
import { PROVIDER_TIMEOUT_MS } from '../provider.js';
import { getProcessStartIdentitySync } from '../../../platform/process-utils.js';
import { beginEffect, effectRecordPath, readEffectRecord, sha256Hex, transitionEffect } from '../journal.js';

const race = vi.hoisted(() => ({
  afterBegin: undefined as ((result: { record: { state: string } }) => void) | undefined,
}));
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { buildOptInTools } from '../../../tools/opt-in-tools.js';
import { runEffectCommitTool } from '../../../tools/effect-tools.js';
import {
  RELEASE_INPUT,
  callCounts,
  cleanupCases,
  effectFileCount,
  freshCase,
  resetCases,
  setMode,
  type Case,
} from './commit-test-helpers.js';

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
      race.afterBegin?.(result);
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

beforeEach(() => {
  resetCases();
  journalHook.afterCreate = undefined;
  journalHook.afterOutcomeUnknownRefusal = undefined;
});

afterEach(() => {
  cleanupCases();
});

/** Backdate a dispatched record past its lease, as it is once its sender has been gone for longer than two timeouts. */
function expireDispatch(c: Case, effectId: string): void {
  const path = effectRecordPath(c.stateDir, 'release', effectId);
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), updated_at: new Date(0).toISOString() }));
}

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

  it('preserves a settlement that completes before accept returns', async () => {
    const c = freshCase();
    setMode(c, 'gated_accept');
    const input = { effect_kind: 'release', effect_id: 'e43', args: { tag: 'v1' } };
    const pending = effectCommit(input, c.options());
    expect(readEffectRecord(c.stateDir, 'release', 'e43')?.state).toBe('dispatched');

    const binding = { effect_kind: 'release', args: input.args, session_id: 'session-1' };
    const settled = transitionEffect({
      stateDir: c.stateDir,
      scope: 'release',
      key: 'e43',
      bindingSha256: sha256Hex(canonicalJson(binding)),
      to: 'rejected',
      receipt: { decision: 'rejected', receipt_id: 'r-other', projection: null, source: 'provider' },
    });
    expect(settled).toMatchObject({ status: 'updated', record: { state: 'rejected' } });
    writeFileSync(join(c.providerDir, 'accept-gate'), '');

    expect(await pending).toMatchObject({ ok: true, decision: 'rejected', receipt_id: 'r-other', projection: null, replayed: true });
    expect(callCounts(c)).toEqual({ describe: 0, accept: 1, query: 0 });
  });

  it('does not move an accept that is still in flight to outcome_unknown', async () => {
    const c = freshCase();
    setMode(c, 'gated_accept');
    const input = { effect_kind: 'release', effect_id: 'e52', args: { tag: 'v1' } };
    const pending = effectCommit(input, c.options());
    expect(readEffectRecord(c.stateDir, 'release', 'e52')?.state).toBe('dispatched');

    expect(await effectCommit(input, c.options())).toMatchObject({ ok: false, error: 'outcome_unknown' });
    expect(readEffectRecord(c.stateDir, 'release', 'e52')?.state).toBe('dispatched');
    expect(callCounts(c).query).toBe(0);

    writeFileSync(join(c.providerDir, 'accept-gate'), '');
    expect(await pending).toMatchObject({ ok: true, decision: 'accepted', replayed: false });
    expect(readEffectRecord(c.stateDir, 'release', 'e52')?.state).toBe('accepted');
    expect(callCounts(c)).toEqual({ describe: 0, accept: 1, query: 0 });
  });

  it('reclaims an accept fence left by a process that is gone', async () => {
    const c = freshCase();
    const input = { effect_kind: 'release', effect_id: 'e53', args: { tag: 'v1' } };
    const bindingSha256 = sha256Hex(canonicalJson({ effect_kind: 'release', args: input.args, session_id: 'session-1' }));
    beginEffect({ stateDir: c.stateDir, scope: 'release', key: 'e53', bindingSha256 });
    transitionEffect({ stateDir: c.stateDir, scope: 'release', key: 'e53', bindingSha256, to: 'dispatched' });
    const fence = `${effectRecordPath(c.stateDir, 'release', 'e53')}.accept.lock`;
    writeFileSync(fence, JSON.stringify({ pid: 2147483647, timestamp: 0 }));
    utimesSync(fence, new Date(0), new Date(0));
    expireDispatch(c, 'e53');

    expect(await effectCommit(input, c.options())).toMatchObject({ ok: false, error: 'outcome_unknown' });
    expect(readEffectRecord(c.stateDir, 'release', 'e53')?.state).toBe('outcome_unknown');
    expect(callCounts(c).query).toBe(1);
  });

  it('keeps the accept fence of a dead process while it is younger than two provider rounds', async () => {
    const c = freshCase();
    const input = { effect_kind: 'release', effect_id: 'e54', args: { tag: 'v1' } };
    const bindingSha256 = sha256Hex(canonicalJson({ effect_kind: 'release', args: input.args, session_id: 'session-1' }));
    beginEffect({ stateDir: c.stateDir, scope: 'release', key: 'e54', bindingSha256 });
    transitionEffect({ stateDir: c.stateDir, scope: 'release', key: 'e54', bindingSha256, to: 'dispatched' });
    // The timeout here is 20 s, so two rounds are 44 s. A 30 s default would reclaim this 35 s old fence and query.
    const fence = `${effectRecordPath(c.stateDir, 'release', 'e54')}.accept.lock`;
    writeFileSync(fence, JSON.stringify({ pid: 2147483647, timestamp: Date.now() - 35_000 }));
    const mtime = new Date(Date.now() - 35_000);
    utimesSync(fence, mtime, mtime);

    expect(await effectCommit(input, c.options())).toMatchObject({ ok: false, error: 'outcome_unknown' });
    expect(readEffectRecord(c.stateDir, 'release', 'e54')?.state).toBe('dispatched');
    expect(callCounts(c)).toEqual({ describe: 0, accept: 0, query: 0 });
  });

  it.skipIf(process.platform === 'win32' || getProcessStartIdentitySync(process.pid) === null)('reclaims an accept fence whose PID another process has taken', async () => {
    const c = freshCase();
    const input = { effect_kind: 'release', effect_id: 'e55', args: { tag: 'v1' } };
    const bindingSha256 = sha256Hex(canonicalJson({ effect_kind: 'release', args: input.args, session_id: 'session-1' }));
    beginEffect({ stateDir: c.stateDir, scope: 'release', key: 'e55', bindingSha256 });
    transitionEffect({ stateDir: c.stateDir, scope: 'release', key: 'e55', bindingSha256, to: 'dispatched' });
    // The PID is alive (this test process), but the recorded start identity is not its own: the holder is gone.
    const fence = `${effectRecordPath(c.stateDir, 'release', 'e55')}.accept.lock`;
    // On Linux the start identity is compared only for a lock written in the reader's PID namespace.
    const ns = process.platform === 'linux' ? readlinkSync('/proc/self/ns/pid') : undefined;
    writeFileSync(fence, JSON.stringify({ pid: process.pid, timestamp: 0, start: 'another-process', ...(ns ? { ns } : {}) }));
    utimesSync(fence, new Date(0), new Date(0));
    expireDispatch(c, 'e55');

    expect(await effectCommit(input, c.options())).toMatchObject({ ok: false, error: 'outcome_unknown' });
    expect(readEffectRecord(c.stateDir, 'release', 'e55')?.state).toBe('outcome_unknown');
    expect(callCounts(c).query).toBe(1);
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

  it('requires strict qualification when both strict and explicit rules match regardless of order', async () => {
    const strict: EffectRule = { tool: 'Bash', match: 'gh release create', effect_kind: 'release', require: 'strict' };
    const explicit: EffectRule = {
      tool: 'Bash',
      match: 'gh release create',
      effect_kind: 'release',
      require: 'explicit_no_blind_retry',
    };
    for (const rules of [[strict, explicit], [explicit, strict]]) {
      const c = freshCase();
      setMode(c, 'weak_only');
      const out = await effectCommit(RELEASE_INPUT, c.options({ rules }));
      expect(out).toMatchObject({ ok: false, error: 'provider_not_qualified' });
      expect(callCounts(c)).toEqual({ describe: 1, accept: 0, query: 0 });
      expect(effectFileCount(c, 'release')).toBe(0);
    }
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

  it('replays a terminal acceptance when an unqualified describe resolves after another caller settled', async () => {
    const c = freshCase();
    setMode(c, 'gated_unqualified');
    const rules: EffectRule[] = [{ tool: 'Bash', match: 'gh release create', effect_kind: 'release', require: 'strict' }];
    const input = { effect_kind: 'release', effect_id: 'e50', args: { tag: 'v1' } };
    const delayed = effectCommit(input, c.options({ rules }));
    const first = await effectCommit(input, c.options());
    expect(first).toMatchObject({ ok: true, decision: 'accepted', replayed: false });

    writeFileSync(join(c.providerDir, 'describe-gate'), '');
    expect(await delayed).toMatchObject({ ok: true, decision: 'accepted', receipt_id: 'r-e50', replayed: true });
    expect(callCounts(c)).toEqual({ describe: 1, accept: 1, query: 0 });
  });

  it('replays terminal settlement when a surviving intent qualification refusal resolves after settlement', async () => {
    const c = freshCase();
    const input = { effect_kind: 'release', effect_id: 'e51', args: { tag: 'v1' } };
    const bindingSha256 = sha256Hex(
      canonicalJson({ effect_kind: 'release', args: { tag: 'v1' }, session_id: 'session-1' }),
    );
    expect(beginEffect({ stateDir: c.stateDir, scope: 'release', key: 'e51', bindingSha256 }).status).toBe('created');
    setMode(c, 'gated_unqualified');
    const rules: EffectRule[] = [{ tool: 'Bash', match: 'gh release create', effect_kind: 'release', require: 'strict' }];
    const delayed = effectCommit(input, c.options({ rules }));
    const first = await effectCommit(input, c.options());
    expect(first).toMatchObject({ ok: true, decision: 'accepted', replayed: false });

    writeFileSync(join(c.providerDir, 'describe-gate'), '');
    expect(await delayed).toMatchObject({ ok: true, decision: 'accepted', receipt_id: 'r-e51', replayed: true });
    expect(callCounts(c)).toEqual({ describe: 1, accept: 1, query: 0 });
  });

  it('answers a busy fence on an intent record with a retry message and calls nothing', async () => {
    const c = freshCase();
    const input = { effect_kind: 'release', effect_id: 'e56', args: { tag: 'v1' } };
    const bindingSha256 = sha256Hex(canonicalJson({ effect_kind: 'release', args: input.args, session_id: 'session-1' }));
    beginEffect({ stateDir: c.stateDir, scope: 'release', key: 'e56', bindingSha256 });
    // A live holder with a fresh fence: another caller is in the middle of its claim.
    writeFileSync(
      `${effectRecordPath(c.stateDir, 'release', 'e56')}.accept.lock`,
      JSON.stringify({ pid: process.pid, timestamp: Date.now() }),
    );

    expect(await effectCommit(input, c.options())).toMatchObject({
      ok: false,
      error: 'outcome_unknown',
      message: expect.stringContaining('retry once it returns'),
    });
    expect(readEffectRecord(c.stateDir, 'release', 'e56')?.state).toBe('intent');
    expect(callCounts(c)).toEqual({ describe: 0, accept: 0, query: 0 });
  });

  it('reports outcome_unknown, not a refusal, when another caller dispatches the intent during qualification', async () => {
    const c = freshCase();
    const input = { effect_kind: 'release', effect_id: 'e57', args: { tag: 'v1' } };
    const bindingSha256 = sha256Hex(canonicalJson({ effect_kind: 'release', args: input.args, session_id: 'session-1' }));
    beginEffect({ stateDir: c.stateDir, scope: 'release', key: 'e57', bindingSha256 });
    setMode(c, 'gated_unqualified');
    const rules: EffectRule[] = [{ tool: 'Bash', match: 'gh release create', effect_kind: 'release', require: 'strict' }];
    const delayed = effectCommit(input, c.options({ rules }));
    // Another caller claims the intent while this caller's describe is in flight. That caller sends accept, so this caller
    // must not answer that the effect was not sent.
    transitionEffect({ stateDir: c.stateDir, scope: 'release', key: 'e57', bindingSha256, to: 'dispatched' });

    writeFileSync(join(c.providerDir, 'describe-gate'), '');
    expect(await delayed).toMatchObject({ ok: false, error: 'outcome_unknown' });
    expect(readEffectRecord(c.stateDir, 'release', 'e57')?.state).toBe('dispatched');
    expect(callCounts(c)).toEqual({ describe: 1, accept: 0, query: 0 });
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

  it.skipIf(process.platform === 'win32')('refuses a FIFO effect record without waiting for a writer', async () => {
    const c = freshCase();
    const path = effectRecordPath(c.stateDir, 'release', 'e-fifo');
    mkdirSync(dirname(path), { recursive: true });
    execFileSync('mkfifo', [path]);
    await expect(effectCommit({ ...RELEASE_INPUT, effect_id: 'e-fifo' }, c.options())).rejects.toThrow(/regular file/);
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

  it('never settles an outcome_unknown effect without a provider answer', async () => {
    const c = freshCase();
    setMode(c, 'crash_and_query_down');
    const input = { effect_kind: 'release', effect_id: 'e6', args: { tag: 'v1' } };
    expect(await effectCommit(input, c.options())).toMatchObject({ error: 'outcome_unknown' });
    expect(await effectCommit(input, c.options())).toMatchObject({ error: 'outcome_unknown' });
    expect(readEffectRecord(c.stateDir, 'release', 'e6')?.state).toBe('outcome_unknown');
    expect(callCounts(c)).toEqual({ describe: 0, accept: 1, query: 1 });
  });

  it('exposes no owner-settle path: only a provider answer changes the journal', async () => {
    const commitModule = await import('../commit.js');
    expect(Object.keys(commitModule)).not.toContain('resolveEffectByOwner');
  });

  it('is an opt-in tool of group effect, hidden when the group is disabled', () => {
    expect(buildOptInTools({}).map((tool) => tool.name)).toEqual([]);
    const enabled = buildOptInTools({ OMC_ENABLE_TOOLS: 'effect' });
    expect(enabled.map((tool) => tool.name)).toEqual(['effect_commit']);
    expect(enabled[0].category).toBe('effect');
    expect(buildOptInTools({ OMC_ENABLE_TOOLS: 'effect', OMC_DISABLE_TOOLS: 'effect' }).map((tool) => tool.name)).toEqual([]);
  });

  it('refuses the tool unless OMC_EFFECT_ACCEPT=1, then runs the provider and returns its receipt', async () => {
    const c = freshCase();
    const command = c.providerCommand;
    const refused = await runEffectCommitTool(RELEASE_INPUT, {
      projectRoot: c.root,
      env: { OMC_EFFECT_PROVIDER_CMD: command },
      sessionId: 'session-1',
    });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain('OMC_EFFECT_ACCEPT');

    const env = { OMC_EFFECT_ACCEPT: '1', OMC_EFFECT_PROVIDER_CMD: command, OMC_STATE_DIR: join(c.root, 'custom-state') };
    const accepted = await runEffectCommitTool({ ...RELEASE_INPUT, effect_id: 'e8' }, { projectRoot: c.root, env, sessionId: 'session-1' });
    expect(accepted.isError).toBeFalsy();
    expect(JSON.parse(accepted.content[0].text)).toMatchObject({ ok: true, decision: 'accepted', receipt_id: 'r-e8' });
    expect(callCounts(c).accept).toBe(1);
  });

  it('reads the rules file of the omc root: a strict rule refuses an unqualified provider, an invalid file is refused', async () => {
    const c = freshCase();
    const env = { OMC_EFFECT_ACCEPT: '1', OMC_EFFECT_PROVIDER_CMD: c.providerCommand, OMC_STATE_DIR: join(c.root, 'custom-state') };
    const root = getOmcRoot(c.root, env);
    mkdirSync(root, { recursive: true });
    const rulesPath = join(root, EFFECT_ACCEPT_RULES_FILE);
    writeFileSync(rulesPath, JSON.stringify([{ tool: 'Bash', match: 'gh release create', effect_kind: 'release', require: 'strict' }]));
    const call = (effectId: string) => runEffectCommitTool({ ...RELEASE_INPUT, effect_id: effectId }, { projectRoot: c.root, env, sessionId: 'session-1' });

    setMode(c, 'unqualified');
    const refused = await call('e40');
    expect(refused.isError).toBe(true);
    expect(JSON.parse(refused.content[0].text)).toMatchObject({ ok: false, error: 'provider_not_qualified' });
    expect(callCounts(c)).toEqual({ describe: 1, accept: 0, query: 0 });

    setMode(c, 'accept');
    expect(JSON.parse((await call('e41')).content[0].text)).toMatchObject({ ok: true, decision: 'accepted' });
    expect(existsSync(join(root, 'state', 'effects', 'release'))).toBe(true);

    writeFileSync(rulesPath, '{not json');
    const invalid = await call('e42');
    expect(invalid.isError).toBe(true);
    expect(JSON.parse(invalid.content[0].text)).toMatchObject({ ok: false, error: 'rules_invalid' });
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

  it('does not turn a live dispatch into outcome_unknown from a racing call', async () => {
    const c = freshCase();
    setMode(c, 'slow_accept');
    const input = { effect_kind: 'release', effect_id: 'e58', args: { tag: 'v1' } };

    const sender = effectCommit(input, c.options());
    await new Promise((resolve) => setTimeout(resolve, 50));
    const racing = await effectCommit(input, c.options());
    expect(racing).toMatchObject({ ok: false, error: 'outcome_unknown' });
    expect(readEffectRecord(c.stateDir, 'release', 'e58')?.state).toBe('dispatched');

    expect(await sender).toMatchObject({ ok: true, decision: 'accepted' });
    expect(readEffectRecord(c.stateDir, 'release', 'e58')?.state).toBe('accepted');
    expect(callCounts(c)).toEqual({ describe: 0, accept: 1, query: 0 });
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
    expect(readEffectRecord(c.stateDir, 'release', 'e27')?.state).toBe('dispatched');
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

  it('does not send a second accept when a racing retry settles the intent before it is claimed', async () => {
    const c = freshCase();
    const input = { effect_kind: 'release', effect_id: 'e50', args: { tag: 'v1' } };
    const bindingSha256 = sha256Hex(canonicalJson({ effect_kind: 'release', args: { tag: 'v1' }, session_id: 'session-1' }));
    race.afterBegin = () => {
      transitionEffect({ stateDir: c.stateDir, scope: 'release', key: 'e50', bindingSha256, to: 'dispatched' });
      transitionEffect({
        stateDir: c.stateDir,
        scope: 'release',
        key: 'e50',
        bindingSha256,
        to: 'accepted',
        receipt: { decision: 'accepted', receipt_id: 'r-e50', projection: {}, source: 'provider' },
      });
    };
    try {
      const out = await effectCommit(input, c.options());
      expect(out).toMatchObject({ ok: true, decision: 'accepted', receipt_id: 'r-e50', replayed: true });
      expect(callCounts(c)).toEqual({ describe: 0, accept: 0, query: 0 });
    } finally {
      race.afterBegin = undefined;
    }
  });

  it('only queries when a racing retry has already moved the intent to dispatched', async () => {
    const c = freshCase();
    const input = { effect_kind: 'release', effect_id: 'e51', args: { tag: 'v1' } };
    const bindingSha256 = sha256Hex(canonicalJson({ effect_kind: 'release', args: { tag: 'v1' }, session_id: 'session-1' }));
    race.afterBegin = () => {
      transitionEffect({ stateDir: c.stateDir, scope: 'release', key: 'e51', bindingSha256, to: 'dispatched' });
    };
    try {
      const out = await effectCommit(input, c.options());
      expect(out).toMatchObject({ ok: false, error: 'outcome_unknown' });
      expect(callCounts(c)).toEqual({ describe: 0, accept: 0, query: 1 });
    } finally {
      race.afterBegin = undefined;
    }
  });

  it.each(['strict', 'explicit_no_blind_retry'] as const)(
    're-checks a %s rule before claiming an intent left before dispatch',
    async (require) => {
      const c = freshCase();
      setMode(c, 'unqualified');
      const input = { effect_kind: 'release', effect_id: 'e52', args: { tag: 'v1' } };
      const bindingSha256 = sha256Hex(canonicalJson({ effect_kind: 'release', args: { tag: 'v1' }, session_id: 'session-1' }));
      expect(beginEffect({ stateDir: c.stateDir, scope: 'release', key: 'e52', bindingSha256 }).status).toBe('created');
      const rules: EffectRule[] = [{ tool: 'Bash', match: 'gh release create', effect_kind: 'release', require }];

      expect(await effectCommit(input, c.options({ rules }))).toMatchObject({ ok: false, error: 'provider_not_qualified' });
      expect(callCounts(c)).toEqual({ describe: 1, accept: 0, query: 0 });
      expect(readEffectRecord(c.stateDir, 'release', 'e52')?.state).toBe('intent');

      setMode(c, 'accept');
      expect(await effectCommit(input, c.options({ rules }))).toMatchObject({ ok: true, decision: 'accepted' });
      expect(callCounts(c)).toEqual({ describe: 2, accept: 1, query: 0 });
    },
  );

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
        receipt: { decision: 'rejected', receipt_id: null, projection: null, source: 'provider' },
      });
    };

    expect(await effectCommit(input, c.options())).toMatchObject({ ok: true, decision: 'rejected', replayed: true });
    expect(readEffectRecord(c.stateDir, 'release', 'e18')?.state).toBe('rejected');
  });


});
