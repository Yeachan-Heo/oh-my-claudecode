/**
 * effect_commit: the provider performs the protected effect. Tests run the provider through a Node test double on the
 * command line; no real service is called.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EFFECT_ACCEPT_RULES_FILE, type EffectRule } from '../../../../scripts/lib/effect-accept.mjs';
import { canonicalJson, effectCommit, resolveEffectByOwner, type EffectCommitOptions } from '../commit.js';
import { beginEffect, readEffectRecord, sha256Hex, transitionEffect } from '../journal.js';

const race = vi.hoisted(() => ({
  afterBegin: undefined as ((result: { record: { state: string } }) => void) | undefined,
}));

vi.mock('../journal.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../journal.js')>();
  return {
    ...actual,
    beginEffect: (input: Parameters<typeof actual.beginEffect>[0]) => {
      const result = actual.beginEffect(input);
      race.afterBegin?.(result);
      return result;
    },
  };
});
import { effectResolveCommand } from '../../../cli/commands/effect.js';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { buildOptInTools } from '../../../tools/opt-in-tools.js';
import { runEffectCommitTool } from '../../../tools/effect-tools.js';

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

  it('settles an unconfirmed effect as the flag says, and refuses the owner command without a terminal', async () => {
    const c = freshCase();
    setMode(c, 'garbage');
    for (const effectId of ['e6', 'e7']) {
      expect(await effectCommit({ ...RELEASE_INPUT, effect_id: effectId }, c.options())).toMatchObject({ error: 'outcome_unknown' });
    }

    const refused = effectResolveCommand(['e6', '--accepted'], { stateDir: c.stateDir, stdinIsTTY: false });
    expect(refused).toMatchObject({ exitCode: 1 });
    expect(refused.message).toContain('terminal');
    // e6 exists, so only the usage check can refuse two flags.
    expect(effectResolveCommand(['e6', '--accepted', '--rejected'], { stateDir: c.stateDir, stdinIsTTY: true })).toEqual({
      exitCode: 1,
      message: 'usage: omc effect resolve <effect_id> --accepted|--rejected',
    });
    expect(readEffectRecord(c.stateDir, 'release', 'e6')?.state).toBe('outcome_unknown');

    expect(effectResolveCommand(['e6', '--rejected'], { stateDir: c.stateDir, stdinIsTTY: true })).toEqual({
      exitCode: 0,
      message: 'effect e6 settled as rejected',
    });
    expect(readEffectRecord(c.stateDir, 'release', 'e6')).toMatchObject({ state: 'rejected', receipt: { source: 'owner' } });

    expect(effectResolveCommand(['e7', '--accepted'], { stateDir: c.stateDir, stdinIsTTY: true })).toEqual({
      exitCode: 0,
      message: 'effect e7 settled as accepted',
    });
    expect(readEffectRecord(c.stateDir, 'release', 'e7')?.state).toBe('accepted');
    expect(effectResolveCommand(['e7', '--rejected'], { stateDir: c.stateDir, stdinIsTTY: true })).toMatchObject({ exitCode: 1 });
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

  it.each([['describe_down'], ['describe_bad_shape'], ['unqualified'], ['no_readback']])(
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

  it('stores the provider receipt and never the argument payload', async () => {
    const c = freshCase();
    await effectCommit({ ...RELEASE_INPUT, effect_id: 'e9', args: { tag: 'v1', body: 'secret-payload' } }, c.options());
    const record = readEffectRecord(c.stateDir, 'release', 'e9');
    expect(record).toMatchObject({ state: 'accepted', receipt: { receipt_id: 'r-e9', decision: 'accepted', source: 'provider' } });
    expect(JSON.stringify(record)).not.toContain('secret-payload');
  });
});
