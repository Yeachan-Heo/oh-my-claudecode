import { describe, expect, it } from 'vitest';
import { transitionPr, type PrFacts, type PrWatchMemory } from '../transitions.js';

const green: PrFacts = {
  state: 'OPEN',
  isDraft: false,
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  reviewDecision: '',
  headRefOid: 'aaa111',
  checks: [{ name: 'build', bucket: 'pass' }],
};

const failing: PrFacts = { ...green, mergeStateStatus: 'UNSTABLE', checks: [{ name: 'build', bucket: 'fail' }] };

function step(memory: PrWatchMemory, facts: PrFacts, localHead?: string) {
  return transitionPr(12, memory, facts, { nowMs: 1_000, localHead });
}

describe('transitionPr', () => {
  it('records the first sighting without events', () => {
    const { events, memory } = step({}, green);
    expect(events).toEqual([]);
    expect(memory).toEqual({ lastHead: 'aaa111', lastState: 'OPEN', conflicting: false });
  });

  it('fires ci_failure once per head and again on a new head', () => {
    const first = step({ lastHead: 'aaa111', lastState: 'OPEN' }, failing);
    expect(first.events.map((e) => e.kind)).toEqual(['ci_failure']);
    expect(first.events[0].summary).toContain('ci_failure');
    expect(first.events[0].summary).toContain('build');
    expect(first.memory.ciFiredHead).toBe('aaa111');

    const repeat = step(first.memory, failing);
    expect(repeat.events).toEqual([]);

    const newHead = step(repeat.memory, { ...failing, headRefOid: 'bbb222' });
    expect(newHead.events.map((e) => e.kind)).toEqual(['head_change', 'ci_failure']);
  });

  it('fires merge_conflict on the rising edge only', () => {
    const conflict = { ...green, mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' };
    const rising = step({ lastHead: 'aaa111', lastState: 'OPEN' }, conflict);
    expect(rising.events.map((e) => e.kind)).toEqual(['merge_conflict']);
    expect(step(rising.memory, conflict).events).toEqual([]);
    const cleared = step(rising.memory, green);
    expect(cleared.events).toEqual([]);
    expect(step(cleared.memory, conflict).events.map((e) => e.kind)).toEqual(['merge_conflict']);
  });

  it('keeps the conflict memory while GitHub still computes mergeability', () => {
    const conflict = { ...green, mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' };
    const rising = step({ lastHead: 'aaa111', lastState: 'OPEN' }, conflict);
    const computing = { ...green, mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' };
    const unknown = step(rising.memory, computing);
    expect(unknown.events).toEqual([]);
    expect(unknown.memory.conflicting).toBe(true);
    expect(step(unknown.memory, conflict).events).toEqual([]);
  });

  it('reports a head change unless the local clone pushed that head', () => {
    const memory = { lastHead: 'aaa111', lastState: 'OPEN', conflicting: false };
    expect(step(memory, { ...green, headRefOid: 'bbb222' }).events.map((e) => e.kind)).toEqual(['head_change']);
    expect(step(memory, { ...green, headRefOid: 'bbb222' }, 'bbb222').events).toEqual([]);
  });

  it('reports a merged or closed PR once and ignores its checks', () => {
    const merged = step({ lastHead: 'aaa111', lastState: 'OPEN' }, { ...failing, state: 'MERGED' });
    expect(merged.events.map((e) => e.kind)).toEqual(['state_change']);
    expect(merged.events[0].summary).toContain('MERGED');
    expect(step(merged.memory, { ...failing, state: 'MERGED' }).events).toEqual([]);
  });

  it('keeps pending checks silent', () => {
    const pending = { ...green, mergeStateStatus: 'UNSTABLE', checks: [{ name: 'build', bucket: 'pending' }] };
    expect(step({ lastHead: 'aaa111', lastState: 'OPEN' }, pending).events).toEqual([]);
  });
});
