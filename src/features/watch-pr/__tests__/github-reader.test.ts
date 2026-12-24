import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  captureGithubObservation,
  createGhProcessExecutor,
  createGhWatchReader,
  type GhCommandResult,
  type GhExecutor,
} from '../github-reader.js';
import { createWatchRun, observeWatchStatus, runWatchStep, WatchQueryError, type WatchIdentity } from '../index.js';

const NOW = Date.parse('2026-12-13T12:00:00.000Z');
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const target = (number = 7): WatchIdentity => ({
  owner: 'example', repo: 'project', number, baseRefName: 'main', headRefName: `feature-${number}`, headSha: SHA_A,
});
const explicit = (number = 7) => ({ owner: 'example', repo: 'project', number });
const view = (number: number, overrides: Record<string, unknown> = {}) => ({
  number, url: `https://github.com/example/project/pull/${number}`, state: 'OPEN', isDraft: false,
  mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED',
  headRefOid: SHA_A, headRefName: `feature-${number}`, baseRefName: 'main', mergedAt: null,
  ...overrides,
});
const fast = (checks: readonly Record<string, unknown>[], code = 0): GhCommandResult =>
  ({ code, stdout: JSON.stringify(checks), stderr: '' });
const threadPage = (
  threads: readonly (readonly [string, boolean])[], endCursor: string | null = null, head = SHA_A,
  hasNextPage = endCursor !== null,
) => ({
  data: {
    repository: {
      pullRequest: {
        headRefOid: head,
        reviewThreads: {
          pageInfo: { hasNextPage, endCursor },
          nodes: threads.map(([id, isResolved]) => ({ id, isResolved })),
        },
      },
    },
  },
});
const rollupPage = (
  checks: readonly Record<string, unknown>[], endCursor: string | null = null, head = SHA_A,
  hasNextPage = endCursor !== null,
) => ({
  data: {
    repository: {
      pullRequest: {
        headRefOid: head,
        commits: {
          nodes: [{
            commit: {
              oid: head,
              statusCheckRollup: {
                contexts: { pageInfo: { hasNextPage, endCursor }, nodes: checks },
              },
            },
          }],
        },
      },
    },
  },
});
const checkRun = (name: string, status: string, conclusion: string | null = null) =>
  ({ __typename: 'CheckRun', name, status, conclusion });
const statusContext = (context: string, state: string) => ({ __typename: 'StatusContext', context, state });

interface Handlers {
  readonly view?: (number: number) => unknown;
  readonly checks?: (number: number) => GhCommandResult;
  readonly rollup?: (number: number, after: string | null) => unknown;
  readonly threads?: (number: number, after: string | null) => unknown;
}
function transport(handlers: Handlers) {
  const calls: string[][] = [];
  const executor: GhExecutor = async (argv) => {
    calls.push([...argv]);
    const ok = (value: unknown, code = 0, stderr = ''): GhCommandResult =>
      ({ code, stdout: typeof value === 'string' ? value : JSON.stringify(value), stderr });
    if (argv[0] === 'pr' && argv[1] === 'view') return ok(handlers.view!(Number(argv[2])));
    if (argv[0] === 'pr' && argv[1] === 'checks') return handlers.checks!(Number(argv[2]));
    if (argv[0] === 'api') {
      const fields = new Map<string, string>();
      for (let index = 2; index < argv.length; index += 2)
        if ((argv[index] === '-f' || argv[index] === '-F') && argv[index + 1]) {
          const [key, ...rest] = argv[index + 1].split('=');
          fields.set(key, rest.join('='));
        }
      const after = fields.get('after') ?? null;
      const number = Number(fields.get('pr'));
      return (fields.get('query') ?? '').includes('reviewThreads')
        ? ok(handlers.threads!(number, after))
        : ok(handlers.rollup!(number, after));
    }
    throw new Error(`unexpected gh argv: ${argv.join(' ')}`);
  };
  return { executor, calls };
}
const emptyThreads = () => threadPage([]);
const passingChecks = (number: number) => fast([{ name: `ci-${number}`, state: 'SUCCESS', bucket: 'pass' }]);

describe('live GitHub watch reader', () => {
  it('hardens Windows executable lookup before creating a gh process executor', () => {
    const variable = 'NoDefaultCurrentDirectoryInExePath';
    const same = (key: string) => key.toUpperCase() === variable.toUpperCase();
    const saved = Object.entries(process.env).filter(([key]) => same(key));
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    try {
      for (const key of Object.keys(process.env)) if (same(key)) delete process.env[key];
      process.env.nodefaultcurrentdirectoryinexepath = '0';
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
      createGhProcessExecutor();
      expect(Object.keys(process.env).filter(same)).toEqual([variable]);
      expect(process.env[variable]).toBe('1');
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform);
      for (const key of Object.keys(process.env)) if (same(key)) delete process.env[key];
      for (const [key, value] of saved) if (value !== undefined) process.env[key] = value;
    }
  });

  it('captures one complete ordered observation of the explicit targets', async () => {
    const { executor, calls } = transport({
      view: (number) => view(number, { headRefName: number === 8 ? 'feature-$(touch pwned)' : `feature-${number}` }),
      checks: passingChecks,
      threads: (_number, after) => after === null
        ? threadPage([['T1', false]], 'cursor-1')
        : threadPage([['T2', true]], null),
      rollup: () => rollupPage([checkRun('ci', 'COMPLETED', 'SUCCESS')]),
    });
    const observation = await captureGithubObservation({
      targets: [explicit(7), explicit(8)], mode: 'stack', now: () => NOW, executor, reviewRequired: false,
    });
    expect(observation).toMatchObject({
      schemaVersion: 1, sequence: 1, observedAt: new Date(NOW).toISOString(), mode: 'stack',
    });
    expect(observation.targets.map((row) => row.number)).toEqual([7, 8]);
    expect(observation.snapshots[0]).toMatchObject({
      state: 'open', reviewRequired: false,
      checks: { kind: 'available', source: 'graphql-rollup', checks: [{ name: 'ci', state: 'pass' }] },
      threads: {
        kind: 'available',
        threads: [{ id: 'T1', resolved: false, inScope: true }, { id: 'T2', resolved: true, inScope: true }],
      },
    });
    expect(calls.map((argv) => argv.slice(0, 2).join(' '))).toEqual([
      'pr view', 'api graphql', 'api graphql', 'api graphql',
      'pr view', 'api graphql', 'api graphql', 'api graphql',
    ]);
    expect(calls[0]).toEqual([
      'pr', 'view', '7', '--repo', 'example/project', '--json',
      'number,url,state,isDraft,mergeable,mergeStateStatus,reviewDecision,headRefOid,headRefName,baseRefName,mergedAt',
    ]);
    // The SHA-less gh pr checks call is gone: no checks read can escape head binding.
    expect(calls.some((argv) => argv[0] === 'pr' && argv[1] === 'checks')).toBe(false);
    const graphql = calls.filter((argv) => argv[0] === 'api');
    expect(graphql.every((argv) => argv.includes('owner=example') && argv.includes('repo=project'))).toBe(true);
    // The thread query's second page carries the opaque cursor as one argv element.
    expect(graphql[2]).toContain('after=cursor-1');
    // User-controlled branch text is data in stdout only; it never reaches an argv element.
    expect(calls.flat().join(' ')).not.toContain('touch');
    expect(calls.some((argv) => argv.includes('list') || argv.includes('merge') || argv.includes('auth'))).toBe(false);
  });

  it('accepts canonical GitHub casing without changing the requested identity', async () => {
    const { executor } = transport({
      view: () => view(7, { url: 'https://github.com/Example/Project/pull/7' }),
      checks: passingChecks, threads: emptyThreads, rollup: () => rollupPage([]),
    });
    const result = await captureGithubObservation({ targets: [explicit()], mode: 'single', now: () => NOW, executor });
    expect(result.snapshots[0].identity).toMatchObject(target());
  });

  it('accepts a changed head but rejects repository, PR, base, or head-branch drift', async () => {
    let current: Record<string, unknown> = view(7, { headRefOid: SHA_B, url: "https://github.com/Example/Project/pull/7" });
    const { executor } = transport({
      view: () => current, checks: passingChecks, threads: emptyThreads, rollup: () => rollupPage([]),
    });
    const reader = createGhWatchReader({ executor, reviewRequired: false });
    const snapshots = await reader([target()]);
    expect(snapshots[0].identity.headSha).toBe(SHA_B);
    for (const drift of [
      { baseRefName: 'release' },
      { baseRefName: 'Main' },
      { headRefName: 'Feature-7' },
      { headRefName: 'other' },
      { url: 'https://github.com/example/other/pull/7' },
      { url: 'https://github.com/other/project/pull/7' },
      { number: 9 },
    ]) {
      current = view(7, { headRefOid: SHA_B, ...drift });
      await expect(reader([target()])).rejects.toMatchObject({ failure: { kind: 'invalid-context', retryable: false } });
    }
  });

  it('preserves exact merged and closed timestamps and rejects an impossible merge state', async () => {
    const mergedAt = '2026-12-13T11:00:00Z';
    let current: Record<string, unknown> = view(7, { state: 'MERGED', mergedAt });
    const { executor } = transport({ view: () => current });
    const capture = () => captureGithubObservation({ targets: [explicit()], mode: 'single', now: () => NOW, executor });
    expect((await capture()).snapshots[0]).toMatchObject({ state: 'merged', mergedAt, identity: { number: 7 } });
    current = view(7, { state: 'CLOSED', mergedAt: null });
    expect((await capture()).snapshots[0]).toMatchObject({ state: 'closed', mergedAt: null });
    current = view(7, { state: 'MERGED', mergedAt: null });
    await expect(capture()).rejects.toMatchObject({ failure: { kind: 'missing-key' } });
  });

  it('maps rollup check states, keeping pending waiting and unknown conclusions failing', async () => {
    let nodes: readonly Record<string, unknown>[] = [checkRun('ci', 'IN_PROGRESS')];
    const { executor } = transport({
      view: () => view(7), checks: passingChecks, threads: emptyThreads, rollup: () => rollupPage(nodes),
    });
    const capture = () => captureGithubObservation({ targets: [explicit()], mode: 'single', now: () => NOW, executor });
    expect((await capture()).snapshots[0]).toMatchObject({
      checks: { kind: 'available', source: 'graphql-rollup', checks: [{ name: 'ci', state: 'pending' }] },
    });
    nodes = [{ __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'FUTURE_CONCLUSION' }];
    expect((await capture()).snapshots[0]).toMatchObject({
      checks: { kind: 'available', checks: [{ name: 'ci', state: 'fail' }] },
    });
  });

  it.each([
    ['NEUTRAL', 'skipping', 'waiting'],
    ['SKIPPED', 'skipping', 'waiting'],
    ['CANCELLED', 'cancel', 'blocked'],
    ['FAILURE', 'fail', 'blocked'],
  ] as const)('captures GraphQL %s and applies its verdict and confirmation policy', async (conclusion, state, verdict) => {
    const { executor } = transport({
      view: () => view(7), checks: passingChecks, threads: emptyThreads,
      rollup: () => rollupPage([checkRun('ci', 'COMPLETED', conclusion)]),
    });
    const observation = await captureGithubObservation({ targets: [explicit()], mode: 'single', now: () => NOW, executor });
    expect(observation.snapshots[0]).toMatchObject({
      checks: { kind: 'available', source: 'graphql-rollup', checks: [{ name: 'ci', state }] },
    });
    expect(observeWatchStatus(observation)).toMatchObject({ verdict: { kind: verdict }, mergeAuthorized: false });

    const reader = createGhWatchReader({ executor });
    const options = { intervalSeconds: 10, timeoutSeconds: 600, maxAttempts: 10, maxQueryFailures: 3 };
    const first = await runWatchStep(createWatchRun([target()], 'single', NOW, options), { reader, now: () => NOW });
    expect(first).toMatchObject({
      kind: 'observation', done: state !== 'skipping', status: { verdict: { kind: verdict }, mergeAuthorized: false },
    });
    if (state !== 'skipping') {
      expect(first.state.noChecksSince).toEqual([]);
      return;
    }
    expect(first.state.noChecksSince).toEqual([{ identity: target(), observedAt: new Date(NOW).toISOString() }]);
    const confirming = await runWatchStep(first.state, { reader, now: () => NOW + 30_000 });
    expect(confirming).toMatchObject({
      kind: 'observation', done: false, status: { verdict: { kind: 'waiting' }, mergeAuthorized: false },
    });
    expect(confirming.state.noChecksSince).toEqual(first.state.noChecksSince);
    const confirmed = await runWatchStep(confirming.state, { reader, now: () => NOW + 60_000 });
    expect(confirmed).toMatchObject({
      kind: 'observation', done: true, status: {
        verdict: { kind: 'clear' }, mergeAuthorized: false,
        snapshots: [{ checks: { kind: 'available', source: 'graphql-rollup', checks: [{ name: 'ci', state }] } }],
      },
    });
  });

  it.each([
    ['SUCCESS', 'pass', 'clear'],
    ['ERROR', 'fail', 'blocked'],
    ['FAILURE', 'fail', 'blocked'],
  ] as const)('acquires terminal legacy StatusContext %s and applies its verdict', async (state, checkState, verdict) => {
    const { executor } = transport({
      view: () => view(7), threads: emptyThreads,
      rollup: () => rollupPage([statusContext('legacy/deploy', state)]),
    });
    const observation = await captureGithubObservation({ targets: [explicit()], mode: 'single', now: () => NOW, executor });
    expect(observation.snapshots[0]).toMatchObject({
      checks: { kind: 'available', source: 'graphql-rollup', checks: [{ name: 'legacy/deploy', state: checkState }] },
    });
    expect(observeWatchStatus(observation)).toMatchObject({ verdict: { kind: verdict }, mergeAuthorized: false });

    const reader = createGhWatchReader({ executor });
    const step = await runWatchStep(
      createWatchRun([target()], 'single', NOW, { intervalSeconds: 10, timeoutSeconds: 600, maxAttempts: 3, maxQueryFailures: 1 }),
      { reader, now: () => NOW },
    );
    expect(step).toMatchObject({
      kind: 'observation', done: true,
      status: { verdict: { kind: verdict }, mergeAuthorized: false },
    });
  });

  it('keeps oversized GraphQL errors typed and retryable through capture and runner', async () => {
    const { executor } = transport({
      view: () => view(7), threads: emptyThreads,
      rollup: () => ({ errors: [{ message: 'x'.repeat(5000) }] }),
    });
    const observation = await captureGithubObservation({ targets: [explicit()], mode: 'single', now: () => NOW, executor });
    const checks = observation.snapshots[0].state === 'open' ? observation.snapshots[0].checks : null;
    expect(checks).toMatchObject({ kind: 'unavailable', failure: { kind: 'missing-key', retryable: true } });
    if (checks?.kind !== 'unavailable') throw new Error('expected unavailable checks');
    expect(checks.failure.detail).toHaveLength(4096);

    const step = await runWatchStep(
      createWatchRun([target()], 'single', NOW, { intervalSeconds: 10, timeoutSeconds: 600, maxAttempts: 10, maxQueryFailures: 3 }),
      { reader: createGhWatchReader({ executor, reviewRequired: false }), now: () => NOW },
    );
    expect(step).toMatchObject({ kind: 'retry', failure: { kind: 'missing-key', retryable: true } });
    if (step.kind !== 'retry') throw new Error('expected retryable query failure');
    expect(step.failure.detail).toHaveLength(4096);
  });

  it('reads a complete paginated rollup', async () => {
    const { executor } = transport({
      view: () => view(7),
      checks: () => fast([], 1),
      rollup: (_number, after) => after === null
        ? rollupPage([checkRun('build', 'COMPLETED', 'SUCCESS')], 'page-2')
        : rollupPage([statusContext('deploy', 'PENDING')], null),
      threads: emptyThreads,
    });
    const observation = await captureGithubObservation({ targets: [explicit()], mode: 'single', now: () => NOW, executor });
    expect(observation.snapshots[0]).toMatchObject({
      checks: {
        kind: 'available', source: 'graphql-rollup',
        checks: [{ name: 'build', state: 'pass' }, { name: 'deploy', state: 'pending' }],
      },
    });
  });

  it.each(['checks', 'threads'] as const)('rejects incomplete %s pagination metadata and blocks the observation', async (surface) => {
    const observation = await captureGithubObservation({
      targets: [explicit()], mode: 'single', now: () => NOW,
      executor: transport({
        view: () => view(7), checks: passingChecks,
        rollup: () => rollupPage([checkRun('ci', 'COMPLETED', 'SUCCESS')], null, SHA_A, surface === 'checks'),
        threads: () => threadPage([], null, SHA_A, surface === 'threads'),
      }).executor,
    });
    expect(observation.snapshots[0]).toMatchObject(surface === 'checks'
      ? { checks: { kind: 'unavailable', failure: { kind: 'missing-key' } }, threads: { kind: 'available', threads: [] } }
      : { checks: { kind: 'available', checks: [{ name: 'ci', state: 'pass' }] }, threads: { kind: 'unavailable', failure: { kind: 'missing-key' } } });
    expect(observeWatchStatus(observation).verdict).toMatchObject({ kind: 'blocked' });
  });

  it('reports unavailable checks, never configured-none, when both check paths are empty or a rollup page fails', async () => {
    let rollup: (number: number, after: string | null) => unknown = () => ({ data: { repository: { pullRequest: { headRefOid: SHA_A, commits: { nodes: [] } } } } });
    const { executor } = transport({
      view: () => view(7), checks: () => fast([], 1), rollup: (number, after) => rollup(number, after), threads: emptyThreads,
    });
    const capture = () => captureGithubObservation({ targets: [explicit()], mode: 'single', now: () => NOW, executor });
    const empty = await capture();
    expect(empty.snapshots[0]).toMatchObject({
      checks: { kind: 'unavailable', failure: { kind: 'checks-unavailable', retryable: true } },
    });
    expect(JSON.stringify(empty)).not.toContain('configured-none');
    rollup = (_number, after) => {
      if (after === null) return rollupPage([checkRun('ok', 'COMPLETED', 'SUCCESS')], 'next');
      throw new WatchQueryError({ kind: 'command-exit', retryable: true, code: 1, detail: 'rollup page failed' });
    };
    const failed = await capture();
    expect(failed.snapshots[0]).toMatchObject({
      checks: { kind: 'unavailable', failure: { kind: 'command-exit', code: 1 } },
    });
    expect(JSON.stringify(failed)).not.toContain('"ok"');
  });

  it('reports a failed thread page as unavailable without leaking a partial thread list', async () => {
    const { executor } = transport({
      view: () => view(7),
      checks: passingChecks,
      threads: (_number, after) => {
        if (after === null) return threadPage([['T1', false]], 'next');
        throw new WatchQueryError({ kind: 'command-exit', retryable: true, code: 1, detail: 'thread page failed' });
      },
    });
    const observation = await captureGithubObservation({ targets: [explicit()], mode: 'single', now: () => NOW, executor });
    expect(observation.snapshots[0]).toMatchObject({
      threads: { kind: 'unavailable', failure: { kind: 'command-exit', code: 1 } },
    });
    const threads = observation.snapshots[0].state === 'open' ? observation.snapshots[0].threads : null;
    expect(threads).not.toHaveProperty('threads');
  });

  it('normalizes gate enums at the boundary and fails closed on an unknown enum', async () => {
    let current: Record<string, unknown> = view(7, { reviewDecision: '', mergeStateStatus: 'HAS_HOOKS', mergeable: 'CONFLICTING' });
    const { executor } = transport({
      view: () => current, checks: passingChecks, threads: emptyThreads, rollup: () => rollupPage([]),
    });
    const capture = () => captureGithubObservation({ targets: [explicit()], mode: 'single', now: () => NOW, executor });
    expect((await capture()).snapshots[0]).toMatchObject({
      reviewDecision: 'none', mergeStateStatus: 'has_hooks', mergeable: 'conflicting', reviewRequired: true,
    });
    current = view(7, { mergeStateStatus: 'BOGUS' });
    await expect(capture()).rejects.toMatchObject({ failure: { kind: 'missing-key' } });
    current = view(7, { reviewDecision: 'MAYBE' });
    await expect(capture()).rejects.toMatchObject({ failure: { kind: 'missing-key' } });
  });

  it('maps transport stops to typed nonzero failures and rejects malformed explicit targets before any call', async () => {
    for (const [stop, code] of [['timeout', 124], ['cancelled', 130], ['output-limit', 125]] as const) {
      const executor: GhExecutor = async () => ({ code: 0, stdout: '', stderr: '', stop });
      await expect(captureGithubObservation({
        targets: [explicit()], mode: 'single', now: () => NOW, executor,
      })).rejects.toMatchObject({ failure: { kind: 'command-exit', code } });
    }
    const { executor, calls } = transport({ view: () => view(7) });
    for (const bad of [
      { owner: 'example; rm -rf /', repo: 'project', number: 7 },
      { owner: 'example', repo: 'bad repo', number: 7 },
      { owner: 'example', repo: 'project', number: 0 },
    ]) {
      await expect(captureGithubObservation({
        targets: [bad], mode: 'single', now: () => NOW, executor,
      })).rejects.toThrow(/invalid/);
    }
    await expect(captureGithubObservation({
      targets: [explicit(7), explicit(7)], mode: 'stack', now: () => NOW, executor,
    })).rejects.toThrow(RangeError);
    await expect(captureGithubObservation({
      targets: [explicit(7), explicit(8)], mode: 'single', now: () => NOW, executor,
    })).rejects.toThrow(RangeError);
    expect(calls).toEqual([]);
  });

  it('feeds one observation into the bounded runner and keeps a changed head legitimate', async () => {
    let head = SHA_A;
    let base = 'main';
    const { executor } = transport({
      view: () => view(7, { headRefOid: head, baseRefName: base }),
      checks: () => fast([{ name: 'ci', state: 'SUCCESS', bucket: 'pass' }]),
      threads: () => threadPage([], null, head),
      rollup: () => rollupPage([checkRun('ci', 'COMPLETED', 'SUCCESS')], null, head),
    });
    const reader = createGhWatchReader({ executor, reviewRequired: false });
    const options = { intervalSeconds: 10, timeoutSeconds: 600, maxAttempts: 10, maxQueryFailures: 3 };
    const first = await runWatchStep(createWatchRun([target()], 'single', NOW, options), { reader, now: () => NOW });
    expect(first).toMatchObject({
      kind: 'observation', done: true, status: { verdict: { kind: 'clear' }, mergeAuthorized: false },
    });
    head = SHA_B;
    const changed = await runWatchStep(createWatchRun([target()], 'single', NOW, options), { reader, now: () => NOW });
    expect(changed).toMatchObject({
      kind: 'observation', status: { snapshots: [{ identity: { headSha: SHA_B } }] },
    });
    base = 'release';
    const drifted = await runWatchStep(createWatchRun([target()], 'single', NOW, options), { reader, now: () => NOW });
    expect(drifted).toMatchObject({
      kind: 'blocked', exitCode: 7, failure: { kind: 'invalid-context', retryable: false },
    });
  });

  it('never trusts headless gh pr checks even when the head returns to the pinned SHA before the thread page', async () => {
    // A -> B (checks) -> A (thread). A later same-head thread page cannot bind
    // checks that were read while the head was B, so the checks are not authoritative.
    // The rollup for this fixture is head-bound and passing, so the only way to
    // clear would be trusting the SHA-less fast path.
    const { executor, calls } = transport({
      view: () => view(7, { headRefOid: SHA_A }),
      checks: () => fast([{ name: 'ci', state: 'SUCCESS', bucket: 'pass' }]),
      threads: () => threadPage([], null, SHA_A),
      rollup: () => rollupPage([checkRun('rollup-bound', 'COMPLETED', 'SUCCESS')], null, SHA_A),
    });
    const reader = createGhWatchReader({ executor, reviewRequired: false });
    const options = { intervalSeconds: 10, timeoutSeconds: 600, maxAttempts: 3, maxQueryFailures: 2 };
    const step = await runWatchStep(createWatchRun([target()], 'single', NOW, options), { reader, now: () => NOW });
    expect(step).toMatchObject({
      kind: 'observation',
      status: {
        verdict: { kind: 'clear' },
        snapshots: [{ checks: { kind: 'available', source: 'graphql-rollup', checks: [{ name: 'rollup-bound' }] } }],
      },
    });
    expect(calls.some((argv) => argv[0] === 'pr' && argv[1] === 'checks')).toBe(false);
  });

  it('reports checks unavailable, never clear, when the head moves during a read', async () => {
    let serverHead = SHA_A;
    const { executor } = transport({
      view: () => view(7, { headRefOid: SHA_A }),
      checks: () => fast([{ name: 'ci', state: 'SUCCESS', bucket: 'pass' }]),
      threads: () => threadPage([], null, serverHead),
      rollup: () => rollupPage([], null, serverHead),
    });
    const reader = createGhWatchReader({ executor, reviewRequired: false });
    const options = { intervalSeconds: 10, timeoutSeconds: 600, maxAttempts: 3, maxQueryFailures: 2 };
    serverHead = SHA_B;
    const step = await runWatchStep(createWatchRun([target()], 'single', NOW, options), { reader, now: () => NOW });
    expect(step).not.toMatchObject({ kind: 'observation', status: { verdict: { kind: 'clear' } } });
  });

  it('checks the commit OID on every rollup page, and a later empty or null page discards earlier pages', async () => {
    let secondPage: unknown;
    const rollupWithOid = (
      checks: readonly Record<string, unknown>[], endCursor: string | null, head: string, commitOid = head,
    ) => ({
      data: {
        repository: {
          pullRequest: {
            headRefOid: head,
            commits: { nodes: [{ commit: { oid: commitOid, statusCheckRollup: { contexts: { pageInfo: { hasNextPage: endCursor !== null, endCursor }, nodes: checks } } } }] },
          },
        },
      },
    });
    const capture = () => captureGithubObservation({
      targets: [explicit()], mode: 'single', now: () => NOW,
      executor: transport({
        view: () => view(7), checks: () => fast([], 1), threads: emptyThreads,
        rollup: (_number, after) => after === null
          ? rollupWithOid([checkRun('build-A', 'COMPLETED', 'SUCCESS')], 'next', SHA_A)
          : secondPage,
      }).executor,
    });
    secondPage = rollupWithOid([checkRun('test-A', 'COMPLETED', 'SUCCESS')], null, SHA_A);
    expect((await capture()).snapshots[0]).toMatchObject({
      checks: { kind: 'available', source: 'graphql-rollup', checks: [{ name: 'build-A' }, { name: 'test-A' }] },
    });
    secondPage = rollupWithOid([checkRun('test-B', 'COMPLETED', 'SUCCESS')], null, SHA_A, SHA_B);
    expect((await capture()).snapshots[0]).toMatchObject({ checks: { kind: 'unavailable' } });
    secondPage = { data: { repository: { pullRequest: { headRefOid: SHA_A, commits: { nodes: [] } } } } };
    expect((await capture()).snapshots[0]).toMatchObject({ checks: { kind: 'unavailable' } });
    secondPage = { data: { repository: { pullRequest: { headRefOid: SHA_A, commits: { nodes: [{ commit: { statusCheckRollup: null } }] } } } } };
    expect((await capture()).snapshots[0]).toMatchObject({ checks: { kind: 'unavailable' } });
    // A head that moves during the thread read, after checks were read, also invalidates.
    // The thread page is what reports the moved head, so the fast-path checks
    // read before it are discarded instead of clearing the pinned SHA.
    let head = SHA_A;
    const moving = await captureGithubObservation({
      targets: [explicit()], mode: 'single', now: () => NOW,
      executor: transport({
        view: () => view(7, { headRefOid: head }),
        checks: () => fast([{ name: 'ci', state: 'SUCCESS', bucket: 'pass' }]),
        rollup: () => rollupPage([checkRun('ci', 'COMPLETED', 'SUCCESS')], null, head),
        threads: () => {
          head = SHA_B;
          return threadPage([], null, head);
        },
      }).executor,
    });
    expect(moving.snapshots[0]).toMatchObject({
      identity: { headSha: SHA_A },
      checks: { kind: 'available', source: 'graphql-rollup', checks: [{ name: 'ci', state: 'pass' }] },
      threads: { kind: 'unavailable', failure: { kind: 'missing-key' } },
    });
    expect(observeWatchStatus(moving).verdict).toMatchObject({ kind: 'blocked', tier: 'threads' });
  });

  it('never accepts an unknown rollup union member beside passing ones', async () => {
    let rollup: unknown = rollupPage([checkRun('ci', 'COMPLETED', 'SUCCESS')]);
    const capture = () => captureGithubObservation({
      targets: [explicit()], mode: 'single', now: () => NOW,
      executor: transport({ view: () => view(7), checks: passingChecks, threads: emptyThreads, rollup: () => rollup }).executor,
    });
    expect((await capture()).snapshots[0]).toMatchObject({ checks: { kind: 'available', checks: [{ name: 'ci', state: 'pass' }] } });
    rollup = rollupPage([checkRun('ci', 'COMPLETED', 'SUCCESS'), { __typename: 'FutureCheck', name: 'required-policy' }]);
    expect((await capture()).snapshots[0]).toMatchObject({ checks: { kind: 'unavailable' } });
  });

  it('treats a zero-exit GraphQL errors envelope as unavailable, never available data', async () => {
    const errors = [{ type: 'FORBIDDEN', message: 'reviewThreads could not be fully resolved' }];
    const observation = await captureGithubObservation({
      targets: [explicit()], mode: 'single', now: () => NOW,
      executor: transport({
        view: () => view(7), checks: () => fast([], 1),
        threads: () => ({ ...threadPage([]), errors }), rollup: () => ({ ...rollupPage([]), errors }),
      }).executor,
    });
    expect(observation.snapshots[0]).toMatchObject({
      threads: { kind: 'unavailable', failure: { kind: 'missing-key' } },
      checks: { kind: 'unavailable', failure: { kind: 'missing-key' } },
    });
  });

  it('bounds combined stdout+stderr and the retained bytes with the real process executor', async () => {
    const { createGhProcessExecutor } = await import('../github-reader.js');
    const dir = mkdtempSync(join(tmpdir(), 'omc-gh-cap-'));
    try {
      const script = join(dir, 'emit.mjs');
      writeFileSync(script, 'process.stdout.write(Buffer.alloc(256 * 1024, "x")); process.stderr.write(Buffer.alloc(256 * 1024, "y")); setInterval(() => {}, 1000);\n');
      const capped = await createGhProcessExecutor({ ghBinary: process.execPath, timeoutMs: 10_000, killGraceMs: 200, maxOutputBytes: 4096 })([script]);
      expect(capped).toMatchObject({ code: 125, stop: 'output-limit' });
      expect(Buffer.byteLength(capped.stdout) + Buffer.byteLength(capped.stderr)).toBeLessThanOrEqual(4096);
      const stderrOnly = join(dir, 'stderr.mjs');
      writeFileSync(stderrOnly, 'process.stderr.write(Buffer.alloc(256 * 1024, "y"));\n');
      const stderrCapped = await createGhProcessExecutor({ ghBinary: process.execPath, timeoutMs: 10_000, killGraceMs: 200, maxOutputBytes: 1024 })([stderrOnly]);
      expect(stderrCapped).toMatchObject({ code: 125, stop: 'output-limit' });
      expect(Buffer.byteLength(stderrCapped.stderr)).toBeLessThanOrEqual(1024);
      const flood = join(dir, 'flood.mjs');
      writeFileSync(flood, 'process.stdout.write(Buffer.alloc(4 * 1024 * 1024, "x")); setInterval(() => {}, 1000);\n');
      const defaultCapped = await createGhProcessExecutor({ ghBinary: process.execPath, timeoutMs: 10_000, killGraceMs: 200 })([flood]);
      expect(defaultCapped).toMatchObject({ code: 125, stop: 'output-limit' });
      expect(Buffer.byteLength(defaultCapped.stdout) + Buffer.byteLength(defaultCapped.stderr)).toBeLessThanOrEqual(1024 * 1024);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('bounds timeout settlement when descendants retain inherited pipes', async () => {
    const { createGhProcessExecutor } = await import('../github-reader.js');
    const dir = mkdtempSync(join(tmpdir(), 'omc-gh-desc-'));
    try {
      const wrapper = join(dir, 'wrapper.mjs');
      writeFileSync(wrapper, [
        'import { spawn } from "node:child_process";',
        'spawn(process.execPath, ["-e", "setTimeout(() => {}, 2000)"], { stdio: "inherit" });',
        'setInterval(() => {}, 1000);',
      ].join('\n'));
      const started = Date.now();
      const result = await createGhProcessExecutor({ ghBinary: process.execPath, timeoutMs: 100, killGraceMs: 50 })([wrapper]);
      expect(result).toMatchObject({ code: 124, stop: 'timeout' });
      expect(Date.now() - started).toBeLessThan(1000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('escalates to SIGKILL for descendants that ignore SIGTERM after the wrapper closes', async () => {
    const { createGhProcessExecutor } = await import('../github-reader.js');
    const dir = mkdtempSync(join(tmpdir(), 'omc-gh-desc-kill-'));
    let descendantPid = 0;
    try {
      const wrapper = join(dir, 'wrapper.mjs');
      const pidFile = join(dir, 'descendant.pid');
      writeFileSync(wrapper, [
        'import { spawn } from "node:child_process";',
        'import { writeFileSync } from "node:fs";',
        String.raw`const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: 'ignore' });`,
        'writeFileSync(process.argv[2], String(child.pid));',
        'setInterval(() => {}, 1000);',
      ].join('\n'));
      const started = Date.now();
      const result = await createGhProcessExecutor({ ghBinary: process.execPath, timeoutMs: 100, killGraceMs: 500 })([wrapper, pidFile]);
      const elapsed = Date.now() - started;
      expect(result).toMatchObject({ code: 124, stop: 'timeout' });
      expect(elapsed).toBeGreaterThanOrEqual(400);
      descendantPid = Number(readFileSync(pidFile, 'utf8'));
      expect(descendantPid).toBeGreaterThan(0);
      await new Promise((resolve) => setTimeout(resolve, 100));
      let alive = true;
      try { process.kill(descendantPid, 0); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') alive = false;
      }
      expect(alive).toBe(false);
    } finally {
      if (descendantPid > 0) try { process.kill(descendantPid, 'SIGKILL'); } catch { /* already gone */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cancels a spawned child process and returns the typed cancellation result', async () => {
    const { createGhProcessExecutor } = await import('../github-reader.js');
    const started = Date.now();
    const controller = new AbortController();
    const execution = createGhProcessExecutor({ ghBinary: process.execPath, timeoutMs: 10_000, killGraceMs: 100 })([
      '-e', 'setInterval(() => {}, 1000)',
    ], controller.signal);
    setTimeout(() => controller.abort(), 100);
    await expect(execution).resolves.toMatchObject({ code: 130, stop: 'cancelled' });
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('force-kills a child that ignores SIGTERM after the configured grace period', async () => {
    const { createGhProcessExecutor } = await import('../github-reader.js');
    const started = Date.now();
    const script = process.platform === 'win32'
      ? 'setInterval(() => {}, 1000)'
      : "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)";
    const result = await createGhProcessExecutor({
      ghBinary: process.execPath, timeoutMs: 100, killGraceMs: 150,
    })(['-e', script]);
    expect(result).toMatchObject({ code: 124, stop: 'timeout' });
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('keeps SIGKILL escalation armed after a wrapper closes without inherited pipes', async () => {
    const { createGhProcessExecutor } = await import('../github-reader.js');
    if (process.platform === 'win32') {
      const result = await createGhProcessExecutor({
        ghBinary: process.execPath, timeoutMs: 100, killGraceMs: 100,
      })(['-e', 'setInterval(() => {}, 1000)']);
      expect(result).toMatchObject({ code: 124, stop: 'timeout' });
      return;
    }

    const dir = mkdtempSync(join(tmpdir(), 'omc-gh-group-escalation-'));
    const pidFile = join(dir, 'helper.pid');
    let helperPid: number | undefined;
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code !== 'ESRCH';
      }
    };
    try {
      const helper = [
        'process.on("SIGTERM", () => {});',
        `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        'setInterval(() => {}, 1000);',
      ].join(' ');
      const wrapper = [
        'const { spawn } = require("node:child_process");',
        'const { existsSync } = require("node:fs");',
        `spawn(process.execPath, ["-e", ${JSON.stringify(helper)}], { stdio: "ignore" });`,
        `const ready = setInterval(() => { if (existsSync(${JSON.stringify(pidFile)})) { clearInterval(ready); process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000); } }, 5);`,
      ].join(' ');
      const result = await createGhProcessExecutor({
        ghBinary: process.execPath, timeoutMs: 400, killGraceMs: 150,
      })(['-e', wrapper]);
      expect(result).toMatchObject({ code: 124, stop: 'timeout' });
      helperPid = Number(readFileSync(pidFile, 'utf8'));
      expect(Number.isSafeInteger(helperPid) && helperPid > 0).toBe(true);
      const deadline = Date.now() + 1000;
      while (alive(helperPid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
      expect(alive(helperPid)).toBe(false);
    } finally {
      if (helperPid !== undefined && alive(helperPid)) process.kill(helperPid, 'SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('settles timeout and kills descendants that retain inherited output pipes', async () => {
    const { createGhProcessExecutor } = await import('../github-reader.js');
    const started = Date.now();
    const parent = [
      'const { spawn } = require("node:child_process");',
      'spawn(process.execPath, ["-e", "process.on(\\\"SIGTERM\\\", () => {}); setTimeout(() => {}, 4000)"], { stdio: "inherit" });',
      'process.on("SIGTERM", () => {});',
      'setInterval(() => {}, 1000);',
    ].join(' ');
    const result = await createGhProcessExecutor({
      ghBinary: process.execPath, timeoutMs: 100, killGraceMs: 150,
    })(['-e', parent]);
    expect(result).toMatchObject({ code: 124, stop: 'timeout' });
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('rejects a non-regular input without blocking on a writerless FIFO', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-watch-pr-fifo-'));
    const input = join(dir, 'input');
    try {
      if (process.platform === 'win32') mkdirSync(input);
      else execFileSync('mkfifo', [input]);
      const cliUrl = new URL('../cli.ts', import.meta.url).href;
      const argv = ['--status-only', '--input', input];
      const program = `import { runWatchStatusCli } from ${JSON.stringify(cliUrl)}; process.exitCode = runWatchStatusCli(${JSON.stringify(argv)});`;
      const started = Date.now();
      const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', program], {
        encoding: 'utf8', timeout: 4000,
      });
      expect(result.error).toBeUndefined();
      expect(Date.now() - started).toBeLessThan(3500);
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({ kind: 'ERROR', reason: 'invalid-input', exitCode: 1 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('forwards the reader signal to an injected executor for pre-cancel and between-query cancel', async () => {
    const { executor, calls } = transport({
      view: () => view(7), checks: passingChecks,
      threads: emptyThreads, rollup: () => rollupPage([checkRun('ci', 'COMPLETED', 'SUCCESS')]),
    });
    const pre = new AbortController();
    pre.abort();
    // An already-cancelled read fails before the first spawn.
    await expect(createGhWatchReader({ executor, signal: pre.signal })([target()]))
      .rejects.toMatchObject({ failure: { kind: 'command-exit', code: 130 } });
    expect(calls).toEqual([]);
    const between = new AbortController();
    const signals: (AbortSignal | undefined)[] = [];
    const aborting: GhExecutor = async (argv, signal) => {
      signals.push(signal);
      const result = await executor(argv, signal);
      if (signals.length === 1) between.abort();
      return result;
    };
    const [row] = await createGhWatchReader({ executor: aborting, signal: between.signal })([target()]);
    expect(row).toMatchObject({ checks: { kind: 'unavailable', failure: { kind: 'command-exit', code: 130 } } });
    expect(signals).toHaveLength(1);
    expect(signals[0]).toBe(between.signal);
    expect(calls).toHaveLength(1);
  });
});
