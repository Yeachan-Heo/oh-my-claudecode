import { describe, expect, it } from 'vitest';
import {
  observeWatchStatus,
  parseWatchObservation,
  queryBackoffSeconds,
  resolveWatchChecks,
  selectWatchStackVerdict,
  type WatchObservation,
  type WatchSnapshot,
} from '../index.js';

const NOW = Date.parse('2026-12-13T12:00:00.000Z');
const identity = (number = 7) => ({
  owner: 'example', repo: 'project', number,
  baseRefName: 'main', headRefName: `feature-${number}`, headSha: 'a'.repeat(40),
});
const open = (number = 7): Extract<WatchSnapshot, { state: 'open' }> => ({
  state: 'open', identity: identity(number), isDraft: false,
  mergeable: 'mergeable', mergeStateStatus: 'clean', reviewDecision: 'approved', reviewRequired: true,
  checks: { kind: 'available', source: 'gh-pr-checks', checks: [{ name: 'ci', state: 'pass' }] },
  threads: { kind: 'available', threads: [] },
});
const observation = (snapshots: WatchObservation['snapshots'], mode: WatchObservation['mode'] = 'stack'): WatchObservation => ({
  schemaVersion: 1, sequence: 3, observedAt: new Date(NOW).toISOString(), mode,
  targets: [{ ...snapshots[0].identity }, ...snapshots.slice(1).map((row) => ({ ...row.identity }))], snapshots,
});
const verdict = (snapshots: WatchObservation['snapshots']) => selectWatchStackVerdict(snapshots, { nowMs: NOW });

describe('native watch-pr stack policy', () => {
  it('checks conflict, thread, CI, and gate tiers across every PR', () => {
    const gate = { ...open(1), reviewDecision: 'changes_requested' as const };
    const ci = { ...open(2), checks: { kind: 'available' as const, source: 'gh-pr-checks' as const, checks: [{ name: 'ci', state: 'fail' as const }] as const } };
    const threads = { ...open(3), threads: { kind: 'available' as const, threads: [{ id: 'thread', resolved: false, inScope: true }] } };
    const conflict = { ...open(4), mergeable: 'conflicting' as const };
    expect(verdict([gate, ci, threads, conflict])).toMatchObject({ kind: 'blocked', tier: 'conflict', target: identity(4) });
    expect(verdict([gate, ci, threads])).toMatchObject({ kind: 'blocked', tier: 'threads', target: identity(3) });
    expect(verdict([gate, ci])).toMatchObject({ kind: 'blocked', tier: 'ci', target: identity(2) });
    expect(verdict([gate])).toMatchObject({ kind: 'blocked', tier: 'gate', target: identity(1) });
  });

  it('never clears an approved green PR with an unresolved in-scope thread', () => {
    const row = open();
    expect(verdict([{ ...row, threads: { kind: 'available', threads: [{ id: 'T', resolved: false, inScope: true }] } }])).toMatchObject({ kind: 'blocked', tier: 'threads' });
    expect(verdict([{ ...row, threads: { kind: 'available', threads: [
      { id: 'resolved', resolved: true, inScope: true },
      { id: 'excluded', resolved: false, inScope: false },
    ] } }]).kind).toBe('clear');
  });

  it('keeps BLOCKED strict and treats both forms of unknown as waiting', () => {
    expect(verdict([{ ...open(), mergeStateStatus: 'blocked' }])).toMatchObject({ kind: 'blocked', tier: 'gate' });
    expect(verdict([{ ...open(), mergeable: 'unknown' }]).kind).toBe('waiting');
    expect(verdict([{ ...open(), mergeStateStatus: 'unknown' }]).kind).toBe('waiting');
    expect(verdict([{ ...open(), isDraft: true }]).kind).toBe('waiting');
    expect(verdict([{ ...open(), reviewDecision: 'none', reviewRequired: true }]).kind).toBe('blocked');
    expect(verdict([{ ...open(), reviewDecision: 'none', reviewRequired: false }]).kind).toBe('clear');
    expect(verdict([{ ...open(), reviewDecision: 'review_required', reviewRequired: false }]).kind).toBe('blocked');
  });

  it('attributes waiting to the actual PR and does not hide later blockers', () => {
    const pending = { ...open(2), checks: { kind: 'available' as const, source: 'gh-pr-checks' as const, checks: [{ name: 'build', state: 'pending' as const }] as const } };
    expect(verdict([open(1), pending])).toMatchObject({ kind: 'waiting', frontier: identity(2) });
    expect(verdict([pending, { ...open(3), reviewDecision: 'changes_requested' }])).toMatchObject({ kind: 'blocked', tier: 'gate', target: identity(3) });
  });

  it('blocks CLOSED without counting it as MERGED and never completes a merely clear queue', () => {
    const merged: WatchSnapshot = { state: 'merged', identity: identity(1), mergedAt: new Date(NOW - 1).toISOString() };
    const closed: WatchSnapshot = { state: 'closed', identity: identity(2), mergedAt: null };
    expect(verdict([merged, closed])).toMatchObject({ kind: 'blocked', tier: 'gate', target: identity(2) });
    expect(verdict([merged, open(2)])).toMatchObject({ kind: 'clear', prs: [{ kind: 'merged' }, { kind: 'ready', identity: identity(2) }] });
    const clear = observeWatchStatus(observation([merged, open(2)]));
    expect(clear).toMatchObject({ schemaVersion: 1, sequence: 3, observedAt: new Date(NOW).toISOString(), exitCode: 0, queueComplete: false, mergeAuthorized: false });
    expect(observeWatchStatus(observation([merged, open(2)], 'queued-stack'))).toMatchObject({ verdict: { kind: 'waiting', reason: 'merge-queue', frontier: identity(2) }, exitCode: 5, queueComplete: false });
    expect(observeWatchStatus(observation([merged], 'queued-stack'))).toMatchObject({ verdict: { kind: 'allMerged' }, queueComplete: true, mergeAuthorized: false, exitCode: 0 });
  });

  it('requires explicit configured-none evidence and 60 seconds on this exact head identity', () => {
    const firstSeen = { identity: identity(), observedAt: new Date(NOW - 60_000).toISOString() };
    const row = { ...open(), checks: { kind: 'configured-none' as const, evidence: 'branch rules and repository workflow configuration inspected', firstSeen } };
    expect(verdict([row]).kind).toBe('clear');
    expect(selectWatchStackVerdict([row], { nowMs: NOW - 1 }).kind).toBe('waiting');
    expect(verdict([{ ...row, identity: { ...identity(), headSha: 'b'.repeat(40) } }]).kind).toBe('waiting');
    expect(verdict([{ ...row, identity: { ...identity(), baseRefName: 'release' } }]).kind).toBe('waiting');
    expect(verdict([{ ...row, checks: { kind: 'configured-none', evidence: 'configuration inspected' } }]).kind).toBe('waiting');
    const unavailable = resolveWatchChecks([], null);
    expect(unavailable).toMatchObject({ kind: 'unavailable', failure: { kind: 'checks-unavailable', retryable: true } });
    expect(observeWatchStatus(observation([{ ...open(), checks: unavailable }]))).toMatchObject({ exitCode: 7, verdict: { kind: 'blocked', failure: { kind: 'checks-unavailable' } } });
    expect(resolveWatchChecks([], []).kind).toBe('unavailable');
    expect(resolveWatchChecks(null, [{ name: 'fallback', state: 'pass' }])).toMatchObject({ kind: 'available', source: 'graphql-rollup' });
  });

  it('confirms available all-skipped checks on the same full identity instead of waiting forever', () => {
    const firstSeen = { identity: identity(), observedAt: new Date(NOW - 60_000).toISOString() };
    const row = { ...open(), checks: { kind: 'available' as const, source: 'gh-pr-checks' as const, checks: [{ name: 'paths', state: 'skipping' as const }] as const, firstSeen } };
    const parsed = parseWatchObservation(observation([row]));
    expect(observeWatchStatus(parsed)).toMatchObject({ exitCode: 0, verdict: { kind: 'clear' } });
    expect(selectWatchStackVerdict(parsed.snapshots, { nowMs: NOW - 1 }).kind).toBe('waiting');
    expect(verdict([{ ...row, identity: { ...identity(), headSha: 'b'.repeat(40) } }]).kind).toBe('waiting');
    expect(verdict([{ ...open(), checks: { kind: 'available', source: 'gh-pr-checks', checks: [{ name: 'paths', state: 'skipping' }] } }]).kind).toBe('waiting');
  });

  it('propagates thread-query failures and computes retry advice without scheduling it', () => {
    const failure = { kind: 'command-exit' as const, retryable: true as const, code: 29, detail: 'local captured query failed' };
    expect(observeWatchStatus(observation([{ ...open(), threads: { kind: 'unavailable', failure } }]))).toMatchObject({ exitCode: 7, verdict: { kind: 'blocked', failure } });
    expect([1, 2, 3, 4, 8].map((n) => queryBackoffSeconds(10, n))).toEqual([60, 120, 240, 300, 300]);
    expect(queryBackoffSeconds(120, 2)).toBe(240);
    expect(() => queryBackoffSeconds(10, 0)).toThrow(RangeError);
  });
});

describe('native observation boundary', () => {
  it('rejects syntactically shaped timestamps that Date.parse cannot represent', () => {
    const row = { ...open(), checks: { kind: 'configured-none' as const, evidence: 'configuration inspected', firstSeen: { identity: identity(), observedAt: new Date(NOW - 60_000).toISOString() } } };
    for (const invalid of ['2026-12-13T12:00:00+24:00', '2026-12-13T12:00:00+99:99', '2026-12-13T12:00:00+00:99']) {
      expect(Number.isNaN(Date.parse(invalid))).toBe(true);
      expect(() => parseWatchObservation({ ...observation([row]), observedAt: invalid })).toThrow();
      expect(() => parseWatchObservation(observation([{ ...row, checks: { ...row.checks, firstSeen: { identity: identity(), observedAt: invalid } } }]))).toThrow();
      expect(() => parseWatchObservation(observation([{ state: 'merged', identity: identity(), mergedAt: invalid }]))).toThrow();
    }
    expect(parseWatchObservation({ ...observation([row]), observedAt: '2026-12-13T13:00:00+01:00' }).observedAt).toBe('2026-12-13T13:00:00+01:00');
  });

  it('normalizes raw enums but rejects missing gates, unknown enums, empty checks, and mismatched identities', () => {
    const valid = observation([open()], 'single');
    const raw = structuredClone(valid) as unknown as Record<string, any>;
    raw.snapshots[0].mergeable = 'MERGEABLE';
    raw.snapshots[0].reviewDecision = 'APPROVED';
    expect(parseWatchObservation(raw)).toEqual(valid);
    const variants = [
      (x: any) => { delete x.snapshots[0].threads; },
      (x: any) => { x.snapshots[0].mergeable = 'new-state'; },
      (x: any) => { x.snapshots[0].checks.checks = []; },
      (x: any) => { x.snapshots[0].identity.repo = 'other'; },
      (x: any) => { x.snapshots[0].identity.baseRefName = 'other'; },
      (x: any) => { x.snapshots[0].identity.headSha = 'b'.repeat(40); },
      (x: any) => { x.snapshots[0].reviewRequired = 'false'; },
      (x: any) => { x.sequence = 0; },
      (x: any) => { x.observedAt = 'not-a-date'; },
      (x: any) => { x.allowDraft = true; },
      (x: any) => { x.snapshots[0].state = 'merged'; },
    ];
    for (const mutate of variants) {
      const value = structuredClone(valid);
      mutate(value);
      expect(() => parseWatchObservation(value)).toThrow();
    }
    expect(() => parseWatchObservation(observation([open(), open()]))).toThrow();
    expect(() => parseWatchObservation(observation([open(1), open(2)], 'single'))).toThrow();
  });
});
