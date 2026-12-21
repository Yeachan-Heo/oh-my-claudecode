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
import { beginEffect, readEffectRecord, sha256Hex, transitionEffect } from '../journal.js';
import { effectResolveCommand } from '../../../cli/commands/effect.js';
import { buildOptInTools } from '../../../tools/opt-in-tools.js';
import { runEffectCommitTool } from '../../../tools/effect-tools.js';

// A passthrough on transitionEffect: a test can run one action right before the next dispatched transition.
const dispatchHook = vi.hoisted(() => ({ beforeDispatch: undefined as (() => void) | undefined }));

vi.mock('../journal.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../journal.js')>();
  return {
    ...actual,
    transitionEffect: (input: Parameters<typeof actual.transitionEffect>[0]) => {
      if (input.to === 'dispatched' && dispatchHook.beforeDispatch) {
        const hook = dispatchHook.beforeDispatch;
        dispatchHook.beforeDispatch = undefined;
        hook();
      }
      return actual.transitionEffect(input);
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

  it('does not call accept when the record is already terminal at the dispatched transition', async () => {
    const c = freshCase();
    dispatchHook.beforeDispatch = () => {
      transitionEffect({ stateDir: c.stateDir, scope: 'release', key: 'e13', to: 'dispatched' });
      transitionEffect({
        stateDir: c.stateDir,
        scope: 'release',
        key: 'e13',
        to: 'rejected',
        receipt: { decision: 'rejected', receipt_id: null, projection: null, source: 'owner' },
      });
    };

    const outcome = await effectCommit({ effect_kind: 'release', effect_id: 'e13', args: { tag: 'v1' } }, c.options());
    expect(outcome).toMatchObject({ ok: true, decision: 'rejected', replayed: true });
    expect(callCounts(c)).toEqual({ describe: 0, accept: 0, query: 0 });
  });

  it('tells the owner how an intent effect reaches outcome_unknown: a retry of effect_commit after the provider timeout', () => {
    const c = freshCase();
    beginEffect({ stateDir: c.stateDir, scope: 'release', key: 'e14', bindingSha256: 'binding' });

    expect(resolveEffectByOwner({ stateDir: c.stateDir, effectId: 'e14', decision: 'rejected', stdinIsTTY: true })).toMatchObject({
      ok: false,
      error: 'effect_in_flight',
      message: expect.stringContaining('retry effect_commit with the same effect_id and args'),
    });
  });

  it('moves a dispatched effect without a live accept fence to outcome_unknown on a failed retry query', async () => {
    const c = freshCase();
    const bindingSha256 = sha256Hex(canonicalJson({ effect_kind: 'release', args: { tag: 'v1' }, session_id: 'session-1' }));
    beginEffect({ stateDir: c.stateDir, scope: 'release', key: 'e15', bindingSha256 });
    transitionEffect({ stateDir: c.stateDir, scope: 'release', key: 'e15', bindingSha256, to: 'dispatched' });
    setMode(c, 'crash_and_query_down');

    expect(await effectCommit({ effect_kind: 'release', effect_id: 'e15', args: { tag: 'v1' } }, c.options())).toMatchObject({
      ok: false,
      error: 'outcome_unknown',
    });
    expect(readEffectRecord(c.stateDir, 'release', 'e15')).toMatchObject({ state: 'outcome_unknown' });
    expect(resolveEffectByOwner({ stateDir: c.stateDir, effectId: 'e15', decision: 'rejected', stdinIsTTY: true })).toMatchObject({
      ok: true,
      record: { state: 'rejected' },
    });
    expect(callCounts(c)).toEqual({ describe: 0, accept: 0, query: 1 });
  });

  it('recovers an abandoned intent record through the legal outcome_unknown transition', async () => {
    const c = freshCase();
    const bindingSha256 = sha256Hex(canonicalJson({ effect_kind: 'release', args: { tag: 'v1' }, session_id: 'session-1' }));
    beginEffect({ stateDir: c.stateDir, scope: 'release', key: 'abandoned-intent', bindingSha256 });
    setMode(c, 'crash_and_query_down');

    expect(await effectCommit({ effect_kind: 'release', effect_id: 'abandoned-intent', args: { tag: 'v1' } }, c.options())).toMatchObject({
      ok: false,
      error: 'outcome_unknown',
    });
    expect(readEffectRecord(c.stateDir, 'release', 'abandoned-intent')?.state).toBe('outcome_unknown');
    expect(resolveEffectByOwner({ stateDir: c.stateDir, effectId: 'abandoned-intent', decision: 'rejected', stdinIsTTY: true })).toMatchObject({
      ok: true,
      record: { state: 'rejected' },
    });
    expect(callCounts(c)).toMatchObject({ accept: 0, query: 1 });
  });

  it('keeps retry queries fenced until the original accept and its cleanup have finished', async () => {
    const c = freshCase();
    setMode(c, 'stubborn_hang');
    const input = { effect_kind: 'release', effect_id: 'fenced-accept', args: { tag: 'v1' } };
    const original = effectCommit(input, c.options({ timeoutMs: 100 }));
    let originalSettled = false;
    void original.finally(() => { originalSettled = true; });

    const cleanupMarker = join(c.providerDir, 'cleanup-started');
    await vi.waitFor(() => expect(existsSync(cleanupMarker)).toBe(true), { timeout: 3_000, interval: 5 });
    expect(originalSettled).toBe(false);

    expect(await effectCommit(input, c.options({ timeoutMs: 100 }))).toMatchObject({ ok: false, error: 'outcome_unknown' });
    expect(originalSettled).toBe(false);
    expect(readEffectRecord(c.stateDir, 'release', 'fenced-accept')?.state).toBe('dispatched');
    expect(resolveEffectByOwner({ stateDir: c.stateDir, effectId: 'fenced-accept', decision: 'rejected', stdinIsTTY: true })).toMatchObject({
      ok: false,
      error: 'effect_in_flight',
    });
    expect(callCounts(c)).toMatchObject({ accept: 1, query: 0 });

    await expect(original).resolves.toMatchObject({ ok: false, error: 'outcome_unknown' });
    expect(readEffectRecord(c.stateDir, 'release', 'fenced-accept')?.state).toBe('outcome_unknown');
  });

  it('refuses the owner settling an effect the provider may still be running on, and leaves its record alone', () => {
    const c = freshCase();
    beginEffect({ stateDir: c.stateDir, scope: 'release', key: 'e10', bindingSha256: 'binding' });
    beginEffect({ stateDir: c.stateDir, scope: 'release', key: 'e11', bindingSha256: 'binding' });
    transitionEffect({ stateDir: c.stateDir, scope: 'release', key: 'e11', to: 'dispatched' });

    for (const [key, state] of [
      ['e10', 'intent'],
      ['e11', 'dispatched'],
    ] as const) {
      expect(resolveEffectByOwner({ stateDir: c.stateDir, effectId: key, decision: 'rejected', stdinIsTTY: true })).toMatchObject({
        ok: false,
        error: 'effect_in_flight',
      });
      expect(readEffectRecord(c.stateDir, 'release', key)).toMatchObject({ state });
    }
  });

  it('exposes the owner command with the same rules and refuses it without a terminal', () => {
    const c = freshCase();
    expect(effectResolveCommand(['e7', '--accepted'], { stateDir: c.stateDir, stdinIsTTY: false })).toMatchObject({ exitCode: 1 });
    expect(effectResolveCommand(['e7', '--accepted', '--rejected'], { stateDir: c.stateDir, stdinIsTTY: true })).toMatchObject({
      exitCode: 1,
    });
    expect(effectResolveCommand(['e7', '--accepted'], { stateDir: c.stateDir, stdinIsTTY: false }).message).toContain('terminal');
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

  it('refuses an effect with no session id, twice, before any record or provider call', async () => {
    const c = freshCase();
    const env = { OMC_EFFECT_ACCEPT: '1', OMC_EFFECT_PROVIDER_CMD: c.providerCommand };
    const input = { ...RELEASE_INPUT, effect_id: 'e16' };

    const first = await runEffectCommitTool(input, { projectRoot: c.root, env, sessionId: undefined });
    const second = await runEffectCommitTool(input, { projectRoot: c.root, env, sessionId: undefined });
    for (const result of [first, second]) {
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text)).toMatchObject({ ok: false, error: 'session_required' });
    }
    expect(await effectCommit(input, c.options({ sessionId: undefined }))).toMatchObject({ ok: false, error: 'session_required' });
    expect(callCounts(c)).toEqual({ describe: 0, accept: 0, query: 0 });
    expect(existsSync(join(c.stateDir, 'effects'))).toBe(false);
  });

  it('stores the provider receipt and never the argument payload', async () => {
    const c = freshCase();
    await effectCommit({ ...RELEASE_INPUT, effect_id: 'e9', args: { tag: 'v1', body: 'secret-payload' } }, c.options());
    const record = readEffectRecord(c.stateDir, 'release', 'e9');
    expect(record).toMatchObject({ state: 'accepted', receipt: { receipt_id: 'r-e9', decision: 'accepted', source: 'provider' } });
    expect(JSON.stringify(record)).not.toContain('secret-payload');
  });
});
