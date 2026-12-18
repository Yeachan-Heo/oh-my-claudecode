/**
 * The merge gate decides whether a pull request may be merged. GitHub, git and the verification ledger are
 * stubs: `run` answers from a table keyed by the command line, and the ledger is an array of rows.
 */
import { describe, expect, it } from 'vitest';
// @ts-expect-error the merge gate is a standalone script module, not part of the typed src tree
import { decide } from '../../skills/merge-gate/scripts/merge-gate.mjs';

const SHA = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const BASE = 'c'.repeat(40);

type Reply = { code: number; stdout: string };
type Run = (file: string, args: string[]) => Reply;

function ok(value: unknown): Reply {
  return { code: 0, stdout: typeof value === 'string' ? value : JSON.stringify(value) };
}

function fakeRun(table: Record<string, Reply>): Run {
  return (file, args) => {
    const key = [file, ...args].join(' ');
    const hit = Object.keys(table).find((prefix) => key.startsWith(prefix));
    if (hit === undefined) throw new Error(`unexpected call: ${key}`);
    return table[hit];
  };
}

function pullRequest(overrides: Record<string, unknown> = {}) {
  return {
    headRefOid: SHA,
    baseRefOid: BASE,
    headRefName: 'feature',
    state: 'OPEN',
    mergeable: 'MERGEABLE',
    reviewDecision: 'APPROVED',
    files: [{ path: 'docs/notes.md' }],
    ...overrides,
  };
}

function world(overrides: { table?: Record<string, Reply>; reviews?: unknown[]; threads?: unknown[]; localHead?: string } = {}): Run {
  return fakeRun({
    'gh pr view': ok(pullRequest()),
    'git rev-parse HEAD': ok(`${overrides.localHead ?? SHA}\n`),
    'gh repo view': ok({ name: 'r', owner: { login: 'o' } }),
    'gh api repos/o/r/pulls/12/reviews': ok(overrides.reviews ?? [{ commit_id: SHA, state: 'APPROVED', body: '' }]),
    'gh api graphql': ok({
      data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: overrides.threads ?? [] } } } },
    }),
    'omc delivery check': ok({ verdict: 'accepted' }),
    ...overrides.table,
  });
}

const VERIFIED = { ts: '2026-12-18T10:00:00Z', kind: 'verify', ref: '12', sha: SHA, verdict: 'unit-test-verified', evidence: 'npm test' };
const FAILED = { ts: '2026-12-18T11:00:00Z', kind: 'verify', ref: '12', sha: SHA, verdict: 'verifier-failed', evidence: 'npm test' };

describe('merge gate decide', () => {
  it('holds when the local HEAD differs from the remote head', () => {
    const result = decide({ run: world({ localHead: OTHER }), ledger: [VERIFIED], config: {}, args: { pr: '12' } });
    expect(result.decision).toBe('hold');
    expect(result.reasons).toContain('head_mismatch');
  });

  it('counts the latest verification row on the head: a later failed verdict holds the merge', () => {
    const failed = decide({ run: world(), ledger: [VERIFIED, FAILED], config: {}, args: { pr: '12' } });
    expect(failed.reasons).toContain('no_verification');

    const first = decide({ run: world(), ledger: [VERIFIED], config: {}, args: { pr: '12' } });
    expect(first.reasons).not.toContain('no_verification');
  });

  it('merges when every condition holds', () => {
    const result = decide({ run: world(), ledger: [VERIFIED], config: {}, args: { pr: '12' } });
    expect(result).toMatchObject({ decision: 'merge_ok', reasons: [], head_sha: SHA });
  });

  it('holds a change to a protected path until a maintainer authorizes it', () => {
    const run = world({
      table: { 'gh pr view': ok(pullRequest({ files: [{ path: 'src/x.ts' }] })) },
    });
    const config = { protectedPaths: ['src/**'] };
    expect(decide({ run, ledger: [VERIFIED], config, args: { pr: '12' } }).reasons).toContain('protected_surface');
    expect(decide({ run, ledger: [VERIFIED], config, args: { pr: '12', maintainerAuthorized: true } }).reasons)
      .not.toContain('protected_surface');
  });

  it('keeps the owner override from bypassing verification', () => {
    const result = decide({ run: world(), ledger: [], config: {}, args: { pr: '12', admin: true, ownerRequested: true } });
    expect(result.decision).toBe('hold');
    expect(result.reasons).toContain('no_verification');
  });

  it('lets the owner override bypass only the GitHub readiness, not a conflict-free merge', () => {
    const conflicting = world({ table: { 'gh pr view': ok(pullRequest({ mergeable: 'CONFLICTING' })) } });
    expect(decide({ run: conflicting, ledger: [VERIFIED], config: {}, args: { pr: '12' } }).reasons).toContain('not_mergeable');
    expect(decide({ run: conflicting, ledger: [VERIFIED], config: {}, args: { pr: '12', admin: true, ownerRequested: true } }).reasons)
      .not.toContain('not_mergeable');
  });

  it('holds when the configured delivery check does not accept the merge stage', () => {
    const run = world({ table: { 'omc delivery check': { code: 1, stdout: JSON.stringify({ verdict: 'repair', reason: 'fix it' }) } } });
    const result = decide({ run, ledger: [VERIFIED], config: { env: { OMC_DELIVERY_CHECK_COMMAND: '/bin/true' } }, args: { pr: '12' } });
    expect(result.reasons).toContain('delivery_check_repair');
  });

  it('skips the delivery check when no command is configured', () => {
    const run = fakeRun({ ...worldTable(), 'omc delivery check': { code: 1, stdout: '{"verdict":"repair"}' } });
    const result = decide({ run, ledger: [VERIFIED], config: { env: {} }, args: { pr: '12' } });
    expect(result.reasons.some((reason: string) => reason.startsWith('delivery_check_'))).toBe(false);
  });

  it('holds on unresolved review threads and when a gate-recorded base has moved', () => {
    const threads = decide({
      run: world({ threads: [{ isResolved: false }] }),
      ledger: [VERIFIED],
      config: {},
      args: { pr: '12' },
    });
    expect(threads.reasons).toContain('unresolved_threads');

    const gateReview = {
      commit_id: SHA,
      state: 'COMMENTED',
      body: `omc-merge-gate decision\nbase: ${OTHER}`,
    };
    const moved = decide({
      run: world({ reviews: [{ commit_id: SHA, state: 'APPROVED', body: '' }, gateReview] }),
      ledger: [VERIFIED],
      config: {},
      args: { pr: '12' },
    });
    expect(moved.reasons).toContain('base_moved');
  });
});

// The default table of world() without the delivery check, reused by the test that expects it to be skipped.
function worldTable(): Record<string, Reply> {
  return {
    'gh pr view': ok(pullRequest()),
    'git rev-parse HEAD': ok(`${SHA}\n`),
    'gh repo view': ok({ name: 'r', owner: { login: 'o' } }),
    'gh api repos/o/r/pulls/12/reviews': ok([{ commit_id: SHA, state: 'APPROVED', body: '' }]),
    'gh api graphql': ok({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] } } } } }),
  };
}
