import { describe, expect, it } from 'vitest';
import { createBudgetGate, parseRateLimit } from '../budget.js';

describe('parseRateLimit', () => {
  it('reads both the REST core pool and the GraphQL pool', () => {
    const json = JSON.stringify({ resources: { core: { remaining: 4000 }, graphql: { remaining: 50 } } });
    expect(parseRateLimit(json)).toEqual({ core: 4000, graphql: 50 });
  });

  it('rejects a payload without both pools', () => {
    expect(() => parseRateLimit(JSON.stringify({ resources: { core: { remaining: 1 } } }))).toThrow();
  });
});

describe('createBudgetGate', () => {
  it('skips while either pool is under the reserve and logs each edge once', () => {
    const gate = createBudgetGate(200);
    expect(gate.observe({ core: 4000, graphql: 50 })).toEqual({ skip: true, event: 'watch_budget_low' });
    expect(gate.observe({ core: 4000, graphql: 40 })).toEqual({ skip: true });
    expect(gate.observe({ core: 150, graphql: 4000 })).toEqual({ skip: true });
    expect(gate.observe({ core: 4000, graphql: 4000 })).toEqual({ skip: false, event: 'watch_budget_recovered' });
    expect(gate.observe({ core: 4000, graphql: 4000 })).toEqual({ skip: false });
  });
});
