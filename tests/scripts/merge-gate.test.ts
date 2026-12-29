/**
 * The merge gate decides whether a pull request may be merged. GitHub, git and the verification ledger are
 * stubs: `run` answers from a table keyed by the command line, and the ledger is an array of rows.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error the merge gate is a standalone script module, not part of the typed src tree
import { decide, main } from '../../skills/merge-gate/scripts/merge-gate.mjs';

const SHA = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const BASE = 'c'.repeat(40);

type Reply = { code: number; stdout: string; stderr?: string };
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
    baseRefName: 'main',
    state: 'OPEN',
    mergeable: 'MERGEABLE',
    reviewDecision: 'APPROVED',
    author: { login: 'author' },
    ...overrides,
  };
}

// A review by a maintainer (write access) other than the pull request author, approving the head.
const REVIEWER_APPROVAL = { commit_id: SHA, state: 'APPROVED', body: '', user: { login: 'reviewer' }, author_association: 'MEMBER' };

function world(overrides: {
  table?: Record<string, Reply>;
  reviews?: unknown[];
  threads?: unknown[];
  files?: unknown[];
  localHead?: string;
} = {}): Run {
  return fakeRun({
    'gh pr view': ok(pullRequest()),
    'git rev-parse HEAD': ok(`${overrides.localHead ?? SHA}\n`),
    'gh repo view': ok({ name: 'r', owner: { login: 'o' } }),
    'gh api repos/o/r/pulls/12/reviews': ok(overrides.reviews ?? [REVIEWER_APPROVAL]),
    'gh api repos/o/r/pulls/12/files': ok(overrides.files ?? [{ filename: 'docs/notes.md' }]),
    'gh api graphql': ok({
      data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: overrides.threads ?? [] } } } },
    }),
    'gh api repos/o/r/collaborators/': ok({ permission: 'write' }),
    'git rev-parse --git-common-dir': ok(`${process.cwd()}\n`),
    [process.execPath]: ok({ verdict: 'accepted' }),
    ...overrides.table,
  });
}

// The world, except that the permission lookup of one login fails with `stderr`.
function permissionFails(login: string, stderr: string, overrides: Parameters<typeof world>[0] = {}): Run {
  const answer = world(overrides);
  return (file, args) => {
    if ([file, ...args].join(' ') === `gh api repos/o/r/collaborators/${login}/permission`) return { code: 1, stdout: '', stderr };
    return answer(file, args);
  };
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
    const run = world({ files: [{ filename: 'src/x.ts' }] });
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
    const run = world({ table: { [process.execPath]: { code: 1, stdout: JSON.stringify({ verdict: 'repair', reason: 'fix it' }) } } });
    const result = decide({ run, ledger: [VERIFIED], config: { env: { OMC_DELIVERY_CHECK_COMMAND: '/bin/true' } }, args: { pr: '12' } });
    expect(result.reasons).toContain('delivery_check_repair');
  });

  it('skips the delivery check when no command is configured', () => {
    const run = fakeRun({ ...worldTable(), [process.execPath]: { code: 1, stdout: '{"verdict":"repair"}' } });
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
      user: { login: 'maintainer' },
      author_association: 'OWNER',
    };
    const moved = decide({
      run: world({ reviews: [REVIEWER_APPROVAL, gateReview] }),
      ledger: [VERIFIED],
      config: {},
      args: { pr: '12' },
    });
    expect(moved.reasons).toContain('base_moved');
  });

  it('holds when no review is attached to the head, or when only the gate itself reviewed it', () => {
    const none = decide({ run: world({ reviews: [] }), ledger: [VERIFIED], config: {}, args: { pr: '12' } });
    expect(none.reasons).toContain('no_review_on_head');

    const gateOnly = decide({
      run: world({
        reviews: [{ commit_id: SHA, state: 'COMMENTED', body: 'omc-merge-gate decision', user: { login: 'maintainer' }, author_association: 'OWNER' }],
      }),
      ledger: [VERIFIED],
      config: {},
      args: { pr: '12' },
    });
    expect(gateOnly.reasons).toContain('no_review_on_head');
  });

  it('holds when the only reviewer approval is attached to an older commit than the head', () => {
    const result = decide({
      run: world({ reviews: [{ ...REVIEWER_APPROVAL, commit_id: OTHER }] }),
      ledger: [VERIFIED],
      config: {},
      args: { pr: '12' },
    });
    expect(result.reasons).toContain('no_review_on_head');
  });

  it('holds a pull request that is not open', () => {
    const run = world({ table: { 'gh pr view': ok(pullRequest({ state: 'CLOSED' })) } });
    expect(decide({ run, ledger: [VERIFIED], config: {}, args: { pr: '12' } }).reasons).toContain('not_open');
  });

  it('holds when the newest state review of a writer requests changes, even with an empty reviewDecision', () => {
    const run = world({
      reviews: [REVIEWER_APPROVAL, { ...REVIEWER_APPROVAL, state: 'CHANGES_REQUESTED', body: 'fix it' }],
      table: { 'gh pr view': ok(pullRequest({ reviewDecision: '' })) },
    });
    expect(decide({ run, ledger: [VERIFIED], config: {}, args: { pr: '12' } }).reasons).toContain('changes_requested');
  });

  it('lets a later approval from the same writer replace an earlier request for changes', () => {
    const run = world({
      reviews: [{ ...REVIEWER_APPROVAL, state: 'CHANGES_REQUESTED', body: 'fix it' }, REVIEWER_APPROVAL],
      table: { 'gh pr view': ok(pullRequest({ reviewDecision: '' })) },
    });
    expect(decide({ run, ledger: [VERIFIED], config: {}, args: { pr: '12' } }).reasons).not.toContain('changes_requested');
  });

  it('does not count a member whose permission is read only, and holds when the permission lookup fails', () => {
    const readOnly = world({ table: { 'gh api repos/o/r/collaborators/': ok({ permission: 'read' }) } });
    expect(decide({ run: readOnly, ledger: [VERIFIED], config: {}, args: { pr: '12' } }).reasons).toContain('no_review_on_head');
    const failed = world({ table: { 'gh api repos/o/r/collaborators/': { code: 1, stdout: '' } } });
    expect(decide({ run: failed, ledger: [VERIFIED], config: {}, args: { pr: '12' } }).reasons).toContain('no_review_on_head');
  });

  it('holds when the permission lookup of the gate decision author fails, so a base that moved is not hidden', () => {
    const gateReview = {
      commit_id: SHA,
      state: 'COMMENTED',
      body: `omc-merge-gate decision\nbase: ${OTHER}`,
      user: { login: 'maintainer' },
      author_association: 'OWNER',
    };
    const result = decide({
      run: permissionFails('maintainer', 'error connecting to api.github.com', { reviews: [REVIEWER_APPROVAL, gateReview] }),
      ledger: [VERIFIED],
      config: {},
      args: { pr: '12' },
    });
    expect(result.decision).toBe('hold');
    expect(result.reasons).toContain('permission_unknown');
  });

  it('holds when the permission lookup of the reviewer who requested changes fails, so the request is not hidden', () => {
    const request = { ...REVIEWER_APPROVAL, user: { login: 'requester' }, state: 'CHANGES_REQUESTED', body: 'fix it' };
    const result = decide({
      run: permissionFails('requester', 'error connecting to api.github.com', {
        reviews: [REVIEWER_APPROVAL, request],
        table: { 'gh pr view': ok(pullRequest({ reviewDecision: '' })) },
      }),
      ledger: [VERIFIED],
      config: {},
      args: { pr: '12' },
    });
    expect(result.decision).toBe('hold');
    expect(result.reasons).toContain('permission_unknown');
  });

  it('takes a 404 from the permission lookup as a certain no: that login is not a writer and the merge is not held by it', () => {
    const gateReview = {
      commit_id: SHA,
      state: 'COMMENTED',
      body: `omc-merge-gate decision\nbase: ${OTHER}`,
      user: { login: 'maintainer' },
      author_association: 'OWNER',
    };
    const result = decide({
      run: permissionFails('maintainer', 'gh: Not Found (HTTP 404)', { reviews: [REVIEWER_APPROVAL, gateReview] }),
      ledger: [VERIFIED],
      config: {},
      args: { pr: '12' },
    });
    expect(result.reasons).toEqual([]);
    expect(result.decision).toBe('merge_ok');
  });

  it('holds when a reviewer has requested changes', () => {
    const run = world({ table: { 'gh pr view': ok(pullRequest({ reviewDecision: 'CHANGES_REQUESTED' })) } });
    expect(decide({ run, ledger: [VERIFIED], config: {}, args: { pr: '12' } }).reasons).toContain('changes_requested');
  });

  it('holds when the review threads continue past the first page', () => {
    const run = world({
      table: {
        'gh api graphql': ok({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: true }, nodes: [] } } } } }),
      },
    });
    expect(decide({ run, ledger: [VERIFIED], config: {}, args: { pr: '12' } }).reasons).toContain('unresolved_threads');
  });

  it('applies the built-in protected surface when the config sets no protectedPaths', () => {
    const run = world({ files: [{ filename: 'packages/app/package.json' }] });
    expect(decide({ run, ledger: [VERIFIED], config: {}, args: { pr: '12' } }).reasons).toContain('protected_surface');
  });

  it('matches protectedPaths globs: * stays in one segment, ** crosses segments, ? is one character, dots are literal', () => {
    const held = (protectedPaths: string[], path: string) => {
      const run = world({ files: [{ filename: path }] });
      return decide({ run, ledger: [VERIFIED], config: { protectedPaths }, args: { pr: '12' } }).reasons.includes('protected_surface');
    };
    expect(held(['docs/*.md'], 'docs/a.md')).toBe(true);
    expect(held(['docs/*.md'], 'docs/a/b.md')).toBe(false);
    expect(held(['src/**'], 'src/a/b.ts')).toBe(true);
    expect(held(['**/secret.env'], 'secret.env')).toBe(true);
    expect(held(['**/secret.env'], 'config/a/secret.env')).toBe(true);
    expect(held(['a?b'], 'axb')).toBe(true);
    expect(held(['a?b'], 'a/b')).toBe(false);
    expect(held(['a.md'], 'axmd')).toBe(false);
  });

  it('does not count a review by the pull request author, a dismissed review or one from someone without write access', () => {
    const reasonsWith = (review: Record<string, unknown>) => decide({
      run: world({ reviews: [{ commit_id: SHA, body: '', ...review }] }),
      ledger: [VERIFIED],
      config: {},
      args: { pr: '12' },
    }).reasons;
    expect(reasonsWith({ state: 'COMMENTED', user: { login: 'author' }, author_association: 'OWNER' })).toContain('no_review_on_head');
    expect(reasonsWith({ state: 'DISMISSED', user: { login: 'reviewer' }, author_association: 'MEMBER' })).toContain('no_review_on_head');
    expect(reasonsWith({ state: 'APPROVED', user: { login: 'outsider' }, author_association: 'NONE' })).toContain('no_review_on_head');
    expect(reasonsWith({ state: 'COMMENTED', user: { login: 'reviewer' }, author_association: 'COLLABORATOR' }))
      .not.toContain('no_review_on_head');
  });

  it('does not take a decision marker from someone without write access as the gate decision', () => {
    const forged = {
      commit_id: SHA,
      state: 'COMMENTED',
      body: `omc-merge-gate decision\nbase: ${OTHER}`,
      user: { login: 'outsider' },
      author_association: 'NONE',
    };
    const result = decide({ run: world({ reviews: [REVIEWER_APPROVAL, forged] }), ledger: [VERIFIED], config: {}, args: { pr: '12' } });
    expect(result.reasons).not.toContain('base_moved');
  });

  it('holds a pull request that changes .omc/merge-gate.json, even when that file empties protectedPaths', () => {
    const run = world({ files: [{ filename: '.omc/merge-gate.json' }] });
    expect(decide({ run, ledger: [VERIFIED], config: { protectedPaths: [] }, args: { pr: '12' } }).reasons).toContain('protected_surface');
  });

  it('holds when a rename moves a file out of a protected path (the previous path counts)', () => {
    const run = world({ files: [{ filename: 'lib/guard.mjs', previous_filename: 'hooks/guard.mjs' }] });
    expect(decide({ run, ledger: [VERIFIED], config: { protectedPaths: ['hooks/**'] }, args: { pr: '12' } }).reasons)
      .toContain('protected_surface');
  });

  it('reads every page of the changed files, not only the first', () => {
    const page = Array.from({ length: 100 }, (_, i) => ({ filename: `docs/${i}.md` }));
    const run = pagedList('repos/o/r/pulls/12/files', [page, [{ filename: 'hooks/guard.mjs' }]]);
    expect(decide({ run, ledger: [VERIFIED], config: { protectedPaths: ['hooks/**'] }, args: { pr: '12' } }).reasons)
      .toContain('protected_surface');
  });

  it('holds when the changed files reach the page limit, because the list may be cut', () => {
    const full = Array.from({ length: 100 }, (_, i) => ({ filename: `docs/${i}.md` }));
    const run = pagedList('repos/o/r/pulls/12/files', Array.from({ length: 30 }, () => full));
    expect(decide({ run, ledger: [VERIFIED], config: {}, args: { pr: '12' } }).reasons).toContain('files_truncated');
  });

  it('reads every page of the reviews, so a review on a later page counts', () => {
    const page = Array.from({ length: 100 }, () => ({ ...REVIEWER_APPROVAL, commit_id: OTHER }));
    const run = pagedList('repos/o/r/pulls/12/reviews', [page, [REVIEWER_APPROVAL]]);
    expect(decide({ run, ledger: [VERIFIED], config: {}, args: { pr: '12' } }).reasons).not.toContain('no_review_on_head');
  });

  it('holds when the reviews reach the page limit, because the list may be cut', () => {
    const full = Array.from({ length: 100 }, () => ({ ...REVIEWER_APPROVAL, commit_id: OTHER }));
    const run = pagedList('repos/o/r/pulls/12/reviews', Array.from({ length: 30 }, () => full));
    expect(decide({ run, ledger: [VERIFIED], config: {}, args: { pr: '12' } }).reasons).toContain('reviews_truncated');
  });

  it('counts the receipts of this repository (its git common directory) with the pull request rows', () => {
    const repositoryId = `git-common-dir:${realpathSync(process.cwd())}`;
    const receipt = { ...VERIFIED, ref: repositoryId };
    expect(decide({ run: world(), ledger: [receipt], config: {}, args: { pr: '12' } }).reasons).not.toContain('no_verification');
    const failed = { ...FAILED, ref: repositoryId };
    expect(decide({ run: world(), ledger: [VERIFIED, failed], config: {}, args: { pr: '12' } }).reasons).toContain('no_verification');
  });

  it('does not count a receipt of another repository', () => {
    const other = { ...VERIFIED, ref: 'git-common-dir:/inne' };
    expect(decide({ run: world(), ledger: [other], config: {}, args: { pr: '12' } }).reasons).toContain('no_verification');
  });

  it('resolves a git-common-dir printed relative to the working directory, as git before 2.31 prints it', () => {
    const run = world({ table: { 'git rev-parse --git-common-dir': ok('.\n') } });
    const receipt = { ...VERIFIED, ref: `git-common-dir:${realpathSync(process.cwd())}` };
    expect(decide({ run, ledger: [receipt], config: {}, args: { pr: '12' } }).reasons).not.toContain('no_verification');
  });

  it('passes a verification row only with a verdict on the passing list: a word outside the vocabulary holds', () => {
    const result = decide({
      run: world(),
      ledger: [VERIFIED, { ...VERIFIED, verdict: 'verifier-skipped' }],
      config: {},
      args: { pr: '12' },
    });
    expect(result.reasons).toContain('no_verification');
  });

  it('keeps the passing verdicts on the list, and the two blocking verdicts are the only others in the ledger vocabulary', () => {
    const source = readFileSync(new URL('../../src/features/verification-ledger/ledger.ts', import.meta.url), 'utf8');
    const block = /VERIFICATION_VERDICTS = \[([\s\S]*?)\] as const/.exec(source)?.[1] ?? '';
    const vocabulary = [...block.matchAll(/'([^']+)'/g)].map((match) => match[1]);
    const passing = vocabulary.filter((verdict) => {
      const reasons = decide({ run: world(), ledger: [{ ...VERIFIED, verdict }], config: {}, args: { pr: '12' } }).reasons;
      return !reasons.includes('no_verification');
    });
    expect(vocabulary.filter((verdict) => !passing.includes(verdict))).toEqual(['verifier-blocked', 'verifier-failed']);
    expect(passing).toEqual(['live-ui-verified', 'unit-test-verified', 'type-check-only', 'enforcement-verified', 'formally-verified']);
  });
});

describe('merge gate main', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Wraps a run table and records every call, so a test can assert that no merge was attempted.
  function recorded(run: Run) {
    const calls: Array<{ file: string; args: string[] }> = [];
    const wrapped: Run = (file, args) => {
      calls.push({ file, args });
      return run(file, args);
    };
    return { run: wrapped, calls };
  }
  const mergeCalls = (calls: Array<{ file: string; args: string[] }>) =>
    calls.filter((call) => call.file === 'gh' && call.args[0] === 'pr' && call.args[1] === 'merge');
  const mergeTable = { 'gh pr merge': ok('') };

  it('exits 0 and does not merge without --execute', async () => {
    const { run, calls } = recorded(world({ table: mergeTable }));
    expect(await main(['12'], { run, env: {}, config: {}, ledger: [VERIFIED] })).toBe(0);
    expect(mergeCalls(calls)).toHaveLength(0);
  });

  it('refuses --execute without OMC_PR_MERGE=1 with exit 3 and no merge call', async () => {
    const { run, calls } = recorded(world({ table: mergeTable }));
    expect(await main(['12', '--execute'], { run, env: {}, config: {}, ledger: [VERIFIED] })).toBe(3);
    expect(mergeCalls(calls)).toHaveLength(0);
  });

  it('merges with the head pinned when OMC_PR_MERGE=1', async () => {
    const { run, calls } = recorded(world({ table: mergeTable }));
    const code = await main(['12', '--execute'], { run, env: { OMC_PR_MERGE: '1' }, config: {}, ledger: [VERIFIED] });
    expect(code).toBe(0);
    expect(mergeCalls(calls).map((call) => call.args))
      .toEqual([['pr', 'merge', '12', '--match-head-commit', SHA, '--squash']]);
  });

  it('uses the merge method from the configuration', async () => {
    const { run, calls } = recorded(world({ table: mergeTable }));
    await main(['12', '--execute'], { run, env: { OMC_PR_MERGE: '1' }, config: { mergeMethod: 'rebase' }, ledger: [VERIFIED] });
    expect(mergeCalls(calls)[0].args.at(-1)).toBe('--rebase');
  });

  it('prints the sync commands for the base branch of the pull request', async () => {
    const { run } = recorded(world({ table: { ...mergeTable, 'gh pr view': ok(pullRequest({ baseRefName: 'dev' })) } }));
    expect(await main(['12', '--execute'], { run, env: { OMC_PR_MERGE: '1' }, config: {}, ledger: [VERIFIED] })).toBe(0);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('git switch dev'));
  });

  it('does not run the default-branch sync it prints after a merge', async () => {
    const { run, calls } = recorded(world({ table: mergeTable }));
    await main(['12', '--execute'], { run, env: { OMC_PR_MERGE: '1' }, config: {}, ledger: [VERIFIED] });
    expect(calls.filter((call) => call.file === 'git' && call.args[0] !== 'rev-parse')).toHaveLength(0);
  });

  it('holds with exit 1 and does not merge when a rule fails', async () => {
    const { run, calls } = recorded(world({ table: mergeTable }));
    expect(await main(['12', '--execute'], { run, env: { OMC_PR_MERGE: '1' }, config: {}, ledger: [] })).toBe(1);
    expect(mergeCalls(calls)).toHaveLength(0);
  });

  it('refuses --admin without --owner-requested before reading anything', async () => {
    const { run, calls } = recorded(world({ table: mergeTable }));
    expect(await main(['12', '--admin'], { run, env: { OMC_PR_MERGE: '1' }, config: {}, ledger: [VERIFIED] })).toBe(2);
    expect(calls).toHaveLength(0);
  });

  it('adds --admin to the merge only with the owner request, and still requires verification', async () => {
    const conflicting = world({ table: { ...mergeTable, 'gh pr view': ok(pullRequest({ mergeable: 'CONFLICTING' })) } });
    const allowed = recorded(conflicting);
    const argv = ['12', '--execute', '--admin', '--owner-requested'];
    expect(await main(argv, { run: allowed.run, env: { OMC_PR_MERGE: '1' }, config: {}, ledger: [VERIFIED] })).toBe(0);
    expect(mergeCalls(allowed.calls)[0].args.at(-1)).toBe('--admin');

    const unverified = recorded(conflicting);
    expect(await main(argv, { run: unverified.run, env: { OMC_PR_MERGE: '1' }, config: {}, ledger: [] })).toBe(1);
    expect(mergeCalls(unverified.calls)).toHaveLength(0);
  });

  it('exits 2 on an argument it does not know', async () => {
    expect(await main(['12', '--squash'], { run: world(), env: {}, config: {}, ledger: [VERIFIED] })).toBe(2);
  });

  it('exits 2 without merging when git cannot name the repository of the receipts', async () => {
    const failing = { 'git rev-parse --git-common-dir': { code: 128, stdout: '', stderr: 'fatal: not a git repository' } };
    const { run, calls } = recorded(world({ table: { ...mergeTable, ...failing } }));
    expect(await main(['12', '--execute'], { run, env: { OMC_PR_MERGE: '1' }, config: {}, ledger: [VERIFIED] })).toBe(2);
    expect(mergeCalls(calls)).toHaveLength(0);
  });

  it('refuses a .omc/merge-gate.json with an unknown merge method before any merge', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'merge-gate-config-'));
    mkdirSync(join(dir, '.omc'));
    writeFileSync(join(dir, '.omc', 'merge-gate.json'), JSON.stringify({ mergeMethod: 'fast-forward' }));
    try {
      const { run, calls } = recorded(world({ table: { ...mergeTable, 'git rev-parse --show-toplevel': ok(`${dir}\n`) } }));
      expect(await main(['12', '--execute'], { run, env: { OMC_PR_MERGE: '1' }, ledger: [VERIFIED] })).toBe(2);
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('mergeMethod'));
      expect(mergeCalls(calls)).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads a valid mergeMethod from the repository root .omc/merge-gate.json, started in a subdirectory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'merge-gate-config-'));
    mkdirSync(join(dir, '.omc'));
    writeFileSync(join(dir, '.omc', 'merge-gate.json'), JSON.stringify({ mergeMethod: 'rebase' }));
    const sub = join(dir, 'packages', 'app');
    mkdirSync(sub, { recursive: true });
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(sub);
    try {
      const { run, calls } = recorded(world({ table: { ...mergeTable, 'git rev-parse --show-toplevel': ok(`${dir}\n`) } }));
      expect(await main(['12', '--execute'], { run, env: { OMC_PR_MERGE: '1' }, ledger: [VERIFIED] })).toBe(0);
      expect(mergeCalls(calls).map((call) => call.args.at(-1))).toEqual(['--rebase']);
    } finally {
      cwd.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The status checks of the head as gh reports them: a CheckRun has a name, a StatusContext a context.
  const checkRun = (name: string, status: string, conclusion: string | null) => ({ __typename: 'CheckRun', name, status, conclusion });
  const greenRollup = [checkRun('build', 'COMPLETED', 'SUCCESS')];
  const withRollup = (rollup: unknown[]) => ({ 'gh pr view': ok(pullRequest({ statusCheckRollup: rollup })) });
  // The decision printed by the last call of main; a merge prints a line after it, so tests that merge do not use it.
  const printed = () => JSON.parse(String(vi.mocked(console.log).mock.calls.at(-1)?.[0]));
  const viewCall = (calls: Array<{ file: string; args: string[] }>) =>
    calls.find((call) => call.file === 'gh' && call.args[0] === 'pr' && call.args[1] === 'view')?.args;

  it('reads no status checks and prints the same keys without --checks or requireChecks', async () => {
    const { run, calls } = recorded(world({ table: { ...mergeTable, ...withRollup(greenRollup) } }));
    expect(await main(['12'], { run, env: {}, config: {}, ledger: [VERIFIED] })).toBe(0);
    expect(viewCall(calls)).toEqual(['pr', 'view', '12', '--json', 'headRefOid,baseRefOid,baseRefName,headRefName,state,mergeable,reviewDecision,author']);
    expect(Object.keys(printed())).toEqual(['decision', 'reasons', 'head_sha', 'method', 'base']);
  });

  it('--checks shows a red check and leaves the decision unchanged', async () => {
    const { run, calls } = recorded(world({ table: { ...mergeTable, ...withRollup([checkRun('build', 'COMPLETED', 'FAILURE')]) } }));
    expect(await main(['12', '--checks'], { run, env: {}, config: {}, ledger: [VERIFIED] })).toBe(0);
    expect(viewCall(calls)?.at(-1)).toContain('statusCheckRollup');
    expect(printed()).toMatchObject({
      decision: 'merge_ok',
      reasons: [],
      checks: { state: 'failed', failed: ['build'], pending: [], unknown: [] },
    });
  });

  it('requireChecks holds the merge on a red, pending, unknown or missing check, with its reason', async () => {
    const cases: Array<[string, unknown[], string]> = [
      ['red', [checkRun('build', 'COMPLETED', 'FAILURE')], 'ci_failed'],
      ['pending', [checkRun('build', 'IN_PROGRESS', null)], 'ci_pending'],
      ['unknown', [checkRun('build', 'COMPLETED', 'WEIRD')], 'ci_unknown'],
      ['none', [], 'ci_none'],
    ];
    for (const [name, rollup, reason] of cases) {
      const { run, calls } = recorded(world({ table: { ...mergeTable, ...withRollup(rollup) } }));
      expect(await main(['12', '--execute'], { run, env: { OMC_PR_MERGE: '1' }, config: { requireChecks: true }, ledger: [VERIFIED] }), name).toBe(1);
      expect(printed().reasons, name).toContain(reason);
      expect(mergeCalls(calls), name).toHaveLength(0);
    }
  });

  it('requireChecks lets a green head merge, pinned to the head', async () => {
    const { run, calls } = recorded(world({ table: { ...mergeTable, ...withRollup(greenRollup) } }));
    expect(await main(['12', '--execute'], { run, env: { OMC_PR_MERGE: '1' }, config: { requireChecks: true }, ledger: [VERIFIED] })).toBe(0);
    expect(mergeCalls(calls)[0].args.slice(0, 5)).toEqual(['pr', 'merge', '12', '--match-head-commit', SHA]);
  });

  it('--admin does not remove a ci reason', async () => {
    const conflicting = pullRequest({ mergeable: 'CONFLICTING', statusCheckRollup: [checkRun('build', 'COMPLETED', 'FAILURE')] });
    const { run } = recorded(world({ table: { ...mergeTable, 'gh pr view': ok(conflicting) } }));
    expect(await main(['12', '--admin', '--owner-requested'], { run, env: {}, config: { requireChecks: true }, ledger: [VERIFIED] })).toBe(1);
    expect(printed().reasons).toContain('ci_failed');
    expect(printed().reasons).not.toContain('not_mergeable');
  });

  it('a second push still gives no_review_on_head, and the merge stays pinned to the head', async () => {
    const stale = recorded(world({ reviews: [{ ...REVIEWER_APPROVAL, commit_id: OTHER }], table: { ...mergeTable, ...withRollup(greenRollup) } }));
    expect(await main(['12', '--execute'], { run: stale.run, env: { OMC_PR_MERGE: '1' }, config: { requireChecks: true }, ledger: [VERIFIED] })).toBe(1);
    expect(printed().reasons).toContain('no_review_on_head');
    expect(mergeCalls(stale.calls)).toHaveLength(0);
  });

  it('refuses a requireChecks that is not a boolean with exit 2 and no merge', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'merge-gate-config-'));
    mkdirSync(join(dir, '.omc'));
    writeFileSync(join(dir, '.omc', 'merge-gate.json'), JSON.stringify({ requireChecks: 'yes' }));
    try {
      const { run, calls } = recorded(world({ table: { ...mergeTable, 'git rev-parse --show-toplevel': ok(`${dir}\n`) } }));
      expect(await main(['12', '--execute'], { run, env: { OMC_PR_MERGE: '1' }, ledger: [VERIFIED] })).toBe(2);
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('requireChecks'));
      expect(mergeCalls(calls)).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// A world whose list endpoint is served page by page (100 per page), as the REST lists are.
function pagedList(endpoint: string, pages: unknown[][]): Run {
  const base = world();
  return (file, args) => {
    const path = args[1] ?? '';
    if (file === 'gh' && path.startsWith(endpoint)) {
      const page = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? '1');
      return ok(pages[page - 1] ?? []);
    }
    return base(file, args);
  };
}

// The default table of world() without the delivery check, reused by the test that expects it to be skipped.
function worldTable(): Record<string, Reply> {
  return {
    'gh pr view': ok(pullRequest()),
    'git rev-parse HEAD': ok(`${SHA}\n`),
    'gh repo view': ok({ name: 'r', owner: { login: 'o' } }),
    'gh api repos/o/r/pulls/12/reviews': ok([REVIEWER_APPROVAL]),
    'gh api repos/o/r/pulls/12/files': ok([{ filename: 'docs/notes.md' }]),
    'gh api graphql': ok({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] } } } } }),
    'gh api repos/o/r/collaborators/': ok({ permission: 'write' }),
    'git rev-parse --git-common-dir': ok(`${process.cwd()}\n`),
    [process.execPath]: ok({ verdict: 'accepted' }),
  };
}
