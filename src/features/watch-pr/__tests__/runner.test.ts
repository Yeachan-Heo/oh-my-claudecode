import { describe, expect, it } from 'vitest';
import { createWatchRun, runWatchStep, WatchQueryError, type WatchIdentity, type WatchSnapshot } from '../index.js';

const NOW = Date.parse('2026-12-13T12:00:00.000Z');
const identity: WatchIdentity = { owner: 'example', repo: 'project', number: 7, baseRefName: 'main', headRefName: 'feature', headSha: 'a'.repeat(40) };
const green = (): Extract<WatchSnapshot, { state: 'open' }> => ({
  state: 'open', identity, isDraft: false, mergeable: 'mergeable', mergeStateStatus: 'clean', reviewDecision: 'approved', reviewRequired: true,
  checks: { kind: 'available', source: 'gh-pr-checks', checks: [{ name: 'ci', state: 'pass' }] },
  threads: { kind: 'available', threads: [] },
});
const options = { intervalSeconds: 10, timeoutSeconds: 600, maxAttempts: 10, maxQueryFailures: 3 };

describe('bounded externally triggered watch runner', () => {
  it('reads actual injected snapshots once, and never repeats an early or completed invocation', async () => {
    let time = NOW;
    let calls = 0;
    const reader = async () => { calls++; return [{ ...green(), mergeable: 'unknown' }]; };
    const start = createWatchRun([identity], 'single', NOW, options);
    const first = await runWatchStep(start, { reader, now: () => time });
    expect(first).toMatchObject({ kind: 'observation', done: false, status: { verdict: { kind: 'waiting' }, sequence: 1 } });
    const early = await runWatchStep(first.state, { reader, now: () => time });
    expect(early.kind).toBe('not-due');
    expect(calls).toBe(1);
    time += 10_000;
    const clear = await runWatchStep(first.state, { reader: async () => { calls++; return [green()]; }, now: () => time });
    expect(clear).toMatchObject({ kind: 'observation', done: true, status: { verdict: { kind: 'clear' }, sequence: 2, mergeAuthorized: false } });
    expect((await runWatchStep(clear.state, { reader, now: () => time })).kind).toBe('finished');
    expect(calls).toBe(2);
  });

  it('resets the configured-none window on a new head and ignores supplied first-seen history', async () => {
    let time = NOW;
    let sha = identity.headSha;
    const reader = async () => [{
      ...green(), identity: { ...identity, headSha: sha },
      checks: { kind: 'configured-none', evidence: 'branch rules and workflow config inspected', firstSeen: { identity, observedAt: new Date(NOW - 60_000).toISOString() } },
    }];
    let step = await runWatchStep(createWatchRun([identity], 'single', NOW, options), { reader, now: () => time });
    expect(step).toMatchObject({ kind: 'observation', done: false, status: { verdict: { kind: 'waiting' } } });
    time += 60_000;
    sha = 'b'.repeat(40);
    step = await runWatchStep(step.state, { reader, now: () => time });
    expect(step).toMatchObject({ kind: 'observation', done: false, status: { verdict: { kind: 'waiting' }, snapshots: [{ identity: { headSha: sha } }] } });
    time += 60_000;
    step = await runWatchStep(step.state, { reader, now: () => time });
    expect(step).toMatchObject({ kind: 'observation', done: true, status: { verdict: { kind: 'clear' } } });
  });

  it('confirms nonempty all-skipped checks and resets their history on a new head', async () => {
    let time = NOW;
    let sha = identity.headSha;
    const reader = async () => [{
      ...green(), identity: { ...identity, headSha: sha },
      checks: { kind: 'available', source: 'gh-pr-checks', checks: [{ name: 'path-filter', state: 'skipping' }], firstSeen: { identity, observedAt: new Date(NOW - 60_000).toISOString() } },
    }];
    let step = await runWatchStep(createWatchRun([identity], 'single', NOW, options), { reader, now: () => time });
    expect(step).toMatchObject({ kind: 'observation', done: false, state: { noChecksSince: [{ observedAt: new Date(NOW).toISOString() }] }, status: { verdict: { kind: 'waiting' } } });
    time += 60_000;
    sha = 'b'.repeat(40);
    step = await runWatchStep(step.state, { reader, now: () => time });
    expect(step).toMatchObject({ kind: 'observation', done: false, state: { noChecksSince: [{ identity: { headSha: sha }, observedAt: new Date(time).toISOString() }] }, status: { verdict: { kind: 'waiting' } } });
    time += 60_000;
    step = await runWatchStep(step.state, { reader, now: () => time });
    expect(step).toMatchObject({ kind: 'observation', done: true, status: { verdict: { kind: 'clear' } } });
  });

  it.each([
    { kind: 'configured-none', evidence: 'inspected workflow configuration' },
    { kind: 'available', source: 'graphql-rollup', checks: [{ name: 'filter', state: 'skipping' }] },
  ])('restarts the $kind window after a failed read on the same head', async checks => {
    const reader = async () => [{ ...green(), checks }];
    const start = createWatchRun([identity], 'single', NOW, options);
    const first = await runWatchStep(start, { reader, now: () => NOW });
    expect(first.state.noChecksSince).toEqual([{ identity, observedAt: new Date(NOW).toISOString() }]);
    const failed = await runWatchStep(first.state, {
      reader: async () => { throw new WatchQueryError({ kind: 'checks-unavailable', retryable: true, detail: 'interrupted' }); },
      now: () => NOW + 10_000,
    });
    expect(failed).toMatchObject({ kind: 'retry', state: { noChecksSince: [] } });
    const recoveredAt = NOW + 70_000;
    const recovered = await runWatchStep(failed.state, { reader, now: () => recoveredAt });
    expect(recovered).toMatchObject({
      kind: 'observation', done: false, status: { verdict: { kind: 'waiting' } },
      state: { noChecksSince: [{ identity, observedAt: new Date(recoveredAt).toISOString() }] },
    });
    const confirmed = await runWatchStep(recovered.state, { reader, now: () => recoveredAt + 60_000 });
    expect(confirmed).toMatchObject({ kind: 'observation', done: true, status: { verdict: { kind: 'clear' } } });
  });

  it('backs off query failures, caps retries, and preserves failure evidence', async () => {
    let time = NOW;
    let calls = 0;
    const failure = { kind: 'command-exit' as const, retryable: true as const, code: 29, detail: 'captured query failed' };
    const reader = async () => { calls++; throw new WatchQueryError(failure); };
    let step = await runWatchStep(createWatchRun([identity], 'single', NOW, options), { reader, now: () => time });
    expect(step).toMatchObject({ kind: 'retry', retryInSeconds: 60, failure, state: { consecutiveFailures: 1 } });
    time += 60_000;
    step = await runWatchStep(step.state, { reader, now: () => time });
    expect(step).toMatchObject({ kind: 'retry', retryInSeconds: 120, failure });
    time += 120_000;
    step = await runWatchStep(step.state, { reader, now: () => time });
    expect(step).toMatchObject({ kind: 'blocked', exitCode: 7, failure, state: { finished: true } });
    expect(calls).toBe(3);
  });

  it('enforces deadline before and after reads, clamps backoff, and bounds attempts', async () => {
    let time = NOW;
    let calls = 0;
    const reader = async () => { calls++; return [{ ...green(), mergeable: 'unknown' }]; };
    const start = createWatchRun([identity], 'single', NOW, { ...options, timeoutSeconds: 30 });
    const retry = await runWatchStep(start, { reader: async () => { throw new WatchQueryError({ kind: 'checks-unavailable', retryable: true, detail: 'empty reads' }); }, now: () => time });
    expect(retry).toMatchObject({ kind: 'retry', retryInSeconds: 30, state: { nextObservationAtMs: NOW + 30_000 } });
    time += 30_000;
    expect(await runWatchStep(retry.state, { reader, now: () => time })).toMatchObject({ kind: 'timeout', reason: 'deadline', exitCode: 5 });
    expect(calls).toBe(0);
    time = NOW;
    expect(await runWatchStep(start, { reader: async () => { time += 31_000; return [green()]; }, now: () => time })).toMatchObject({ kind: 'timeout', reason: 'deadline' });
    time = NOW;
    const bounded = await runWatchStep(createWatchRun([identity], 'single', NOW, { ...options, maxAttempts: 1 }), { reader, now: () => time });
    expect(bounded).toMatchObject({ kind: 'observation', done: false });
    time += 10_000;
    expect(await runWatchStep(bounded.state, { reader, now: () => time })).toMatchObject({ kind: 'timeout', reason: 'attempt-limit' });
    expect(calls).toBe(1);
  });

  it('keeps whole-stack blocker priority even when a lower tier has unavailable data', async () => {
    const second = { ...identity, number: 8, headRefName: 'next' };
    const failure = { kind: 'checks-unavailable' as const, retryable: true as const, detail: 'empty captured reads' };
    const start = createWatchRun([identity, second], 'stack', NOW, options);
    const conflict = await runWatchStep(start, { reader: async () => [
      { ...green(), checks: { kind: 'unavailable', failure } },
      { ...green(), identity: second, mergeable: 'conflicting' },
    ], now: () => NOW });
    expect(conflict).toMatchObject({ kind: 'observation', done: true, status: { verdict: { kind: 'blocked', tier: 'conflict', target: second }, exitCode: 2 } });
    const retry = await runWatchStep(start, { reader: async () => [
      { ...green(), checks: { kind: 'unavailable', failure } }, { ...green(), identity: second },
    ], now: () => NOW });
    expect(retry).toMatchObject({ kind: 'retry', failure, retryInSeconds: 60 });
    const recovered = await runWatchStep(retry.state, { reader: async () => [green(), { ...green(), identity: second }], now: () => NOW + 60_000 });
    expect(recovered).toMatchObject({ kind: 'observation', done: true, state: { consecutiveFailures: 0 }, status: { verdict: { kind: 'clear' } } });
  });

  it('requires every observed queue row to be merged and fails closed on wrong identities', async () => {
    let time = NOW;
    const second = { ...identity, number: 8, headRefName: 'next' };
    const start = createWatchRun([identity, second], 'queued-stack', NOW, options);
    const first = await runWatchStep(start, { reader: async () => [green(), { ...green(), identity: second }], now: () => time });
    expect(first).toMatchObject({ kind: 'observation', done: false, status: { queueComplete: false, verdict: { reason: 'merge-queue' } } });
    time += 10_000;
    const complete = await runWatchStep(first.state, { reader: async () => [
      { state: 'merged', identity, mergedAt: new Date(time).toISOString() },
      { state: 'merged', identity: second, mergedAt: new Date(time).toISOString() },
    ], now: () => time });
    expect(complete).toMatchObject({ kind: 'observation', done: true, status: { verdict: { kind: 'allMerged' }, queueComplete: true } });
    const wrong = await runWatchStep(start, { reader: async () => [green(), { ...green(), identity: { ...second, repo: 'elsewhere' } }], now: () => time });
    expect(wrong).toMatchObject({ kind: 'blocked', exitCode: 7, failure: { kind: 'invalid-context', retryable: false } });
  });
});
