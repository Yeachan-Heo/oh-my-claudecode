import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pricesFor, type PriceTable } from '../../../../scripts/lib/usage-ledger.mjs';
import type { UsageEvent } from '../codex-usage.js';
import type { UsageCollection } from '../collect.js';
import { fieldsOf, renderReport, reportOf, type ReportOptions } from '../report.js';

// Projects by working directory: a directory under /work/app is the app project, any other is other.
vi.mock('../collect.js', () => ({
  projectOf: (cwd: string): string => (cwd.startsWith('/work/app') ? 'app' : 'other'),
}));

// Local-time noon of a December day, so its day reads the same in every time zone.
const at = (day: number): string => new Date(2026, 11, day, 12).toISOString();

function eventOf(overrides: Partial<UsageEvent>): UsageEvent {
  return {
    key: `k-${Math.random()}`,
    ts: at(30),
    cwd: '/work/app',
    agent: 'claude',
    model: 'm1',
    input: 0,
    output: 0,
    cacheCreation: 0,
    cacheCreation5m: 0,
    cacheRead: 0,
    ...overrides,
  };
}

function collectionOf(events: UsageEvent[], extra: Partial<UsageCollection> = {}): UsageCollection {
  return { events, undated: { rows: 0, tokens: 0 }, warnings: [], notRead: 0, ...extra };
}

const PRICES: PriceTable = { m1: { input: 1, output: 2 } };
const SINCE_MS = new Date(2026, 11, 1).getTime();

function optionsOf(overrides: Partial<ReportOptions>): ReportOptions {
  return { sinceMs: SINCE_MS, by: ['day', 'project', 'agent'], project: null, prices: PRICES, ...overrides };
}

let tmp: string | undefined;
afterEach(() => {
  if (tmp !== undefined) rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
});

describe('fieldsOf', () => {
  it('reads the fields in the order given, each once', () => {
    expect(fieldsOf('model, day,model')).toEqual(['model', 'day']);
  });

  it('names the first field that is not one', () => {
    expect(() => fieldsOf('day,bogus')).toThrow('Unknown field: bogus');
  });
});

describe('reportOf', () => {
  it('groups by the fields, newest day first, then by tokens', () => {
    const report = reportOf(
      collectionOf([
        eventOf({ input: 1_000_000 }),
        eventOf({ output: 500_000 }),
        eventOf({ ts: at(29), agent: 'codex', input: 1_000_000 }),
        eventOf({ cwd: '/work/other', input: 10 }),
      ]),
      optionsOf({}),
    );

    expect(report.rows.map((row) => `${row.day}|${row.project}|${row.agent}`)).toEqual([
      '2026-12-30|app|claude',
      '2026-12-30|other|claude',
      '2026-12-29|app|codex',
    ]);
    expect(report.rows[0].total).toBe(1_500_000);
    expect(report.rows[0].costUsd).toBeCloseTo(2, 10);
    expect(report.total.total).toBe(2_500_010);
  });

  it('prices each row alone, so a prompt threshold applies to the row and not the group', () => {
    const report = reportOf(
      collectionOf([eventOf({ input: 600 }), eventOf({ input: 600 })]),
      optionsOf({ by: ['model'], prices: { m1: { input: 1, over: { threshold: 1000, input: 0.5 } } } }),
    );

    expect(report.rows[0].costUsd).toBeCloseTo(0.0012, 10);
  });

  it('leaves a row without a price out of the cost and lists its model', () => {
    const report = reportOf(
      collectionOf([eventOf({ model: 'gpt-x', input: 2000, output: 500, cacheRead: 120, agent: 'codex' })]),
      optionsOf({ by: ['model'], prices: {} }),
    );

    expect(report.rows[0].costUsd).toBeNull();
    expect(report.rows[0].unpricedTokens).toBe(2620);
    expect(report.total.costUsd).toBeNull();
    expect(report.unpricedModels).toEqual([{ model: 'gpt-x', tokens: 2620, rates: null }]);
  });

  it('lists the rates a row needs that its model lacks, in the order of the pricing file', () => {
    const report = reportOf(
      collectionOf([eventOf({ input: 1, output: 1, cacheCreation: 1, cacheCreation5m: 1, cacheRead: 1 })]),
      optionsOf({ by: ['model'], prices: { m1: { input: 1 } } }),
    );

    expect(report.unpricedModels).toEqual([{ model: 'm1', tokens: 4, rates: ['output', 'cacheWrite', 'cacheRead'] }]);
  });

  it('does not list a rate that a row does not use', () => {
    const report = reportOf(
      collectionOf([eventOf({ input: 1, cacheRead: 1 })]),
      optionsOf({ by: ['model'], prices: { m1: { input: 1, cacheWrite: 3 } } }),
    );

    expect(report.unpricedModels).toEqual([{ model: 'm1', tokens: 2, rates: ['cacheRead'] }]);
  });

  it('keeps only the rows of the project when one is given', () => {
    const report = reportOf(
      collectionOf([eventOf({ input: 1 }), eventOf({ cwd: '/work/other', input: 1 })]),
      optionsOf({ by: ['project'], project: 'other' }),
    );

    expect(report.rows.map((row) => row.project)).toEqual(['other']);
  });

  it('keeps a row per agent for one day and project, and one row for the project alone', () => {
    const events = [eventOf({ input: 100 }), eventOf({ agent: 'codex', input: 200 })];

    const byDayProjectAgent = reportOf(collectionOf(events), optionsOf({}));
    expect(byDayProjectAgent.rows.map((row) => `${row.day}|${row.project}|${row.agent}|${row.total}`)).toEqual([
      '2026-12-30|app|codex|200',
      '2026-12-30|app|claude|100',
    ]);

    const byProject = reportOf(collectionOf(events), optionsOf({ by: ['project'] }));
    expect(byProject.rows).toHaveLength(1);
    expect(byProject.rows[0].total).toBe(300);
  });

  it('has the keys of the JSON report in this order', () => {
    const report = reportOf(collectionOf([eventOf({ input: 1 })]), optionsOf({}));

    expect(Object.keys(report)).toEqual(['since', 'by', 'rows', 'total', 'unpricedModels', 'undated', 'notRead']);
  });

  it('carries the undated rows and the compressed sessions it did not read', () => {
    const report = reportOf(
      collectionOf([], { undated: { rows: 2, tokens: 300 }, notRead: 1 }),
      optionsOf({}),
    );

    expect(report.undated).toEqual({ rows: 2, tokens: 300 });
    expect(report.notRead).toBe(1);
  });
});

describe('renderReport', () => {
  it('prints the columns, then the totals and the notes', () => {
    const text = renderReport(
      reportOf(
        collectionOf([eventOf({ input: 1000, output: 500 }), eventOf({ model: 'gpt-x', agent: 'codex', input: 2000, output: 500, cacheRead: 120 })], { notRead: 2 }),
        optionsOf({ by: ['day', 'agent'] }),
      ),
    );
    const lines = text.split('\n');

    expect(lines[0]).toMatch(/^DAY\s+AGENT\s+INPUT\s+OUTPUT\s+CACHE WRITE\s+CACHE READ\s+COST\s+TOTAL$/);
    expect(text).toContain('2026-12-30  claude');
    expect(text).toContain('$0.0020 + unpriced');
    expect(text).toContain('List prices, not a bill.');
    expect(text).toContain('No price for: gpt-x (2620 tokens). Add it to OMC_PRICING_FILE.');
    expect(text).toContain('Not counted: agents other than Claude Code and Codex');
    expect(text).toContain('2 compressed Codex sessions were not read.');
  });

  it('says which rates the pricing file lacks for a model that has a price table entry', () => {
    const text = renderReport(reportOf(collectionOf([eventOf({ input: 5, cacheRead: 3 })]), optionsOf({ by: ['model'] })));

    expect(text).toContain('No price for: m1 (8 tokens). OMC_PRICING_FILE needs these rates for m1: cacheRead.');
    expect(text).not.toContain('Add it to OMC_PRICING_FILE');
  });

  it('does not advise a pricing file for rows that name no model', () => {
    const text = renderReport(reportOf(collectionOf([eventOf({ model: null, input: 5 })]), optionsOf({ by: ['model'] })));

    expect(text).toContain('No price for: (no model) (5 tokens). These rows name no model, so no pricing file can price them.');
    expect(text).not.toContain('Add it to OMC_PRICING_FILE');
  });

  it('shows a row without any price as no price', () => {
    const text = renderReport(
      reportOf(collectionOf([eventOf({ model: 'gpt-x', input: 5 })]), optionsOf({ by: ['model'], prices: {} })),
    );

    expect(text).toContain('no price');
  });

  it('shows the cost under the smallest amount as below four decimals', () => {
    const text = renderReport(
      reportOf(collectionOf([eventOf({ input: 1 })]), optionsOf({ by: ['model'], prices: { m1: { input: 0.001 } } })),
    );

    expect(text).toContain('<$0.0001');
  });

  it('prints the date of the window when nothing is in it', () => {
    const text = renderReport(reportOf(collectionOf([], { notRead: 1 }), optionsOf({})));

    expect(text).toBe(`No usage since 2026-12-01.\n1 compressed Codex session was not read.`);
  });
});

describe('pricesFor', () => {
  it('adds the models of the pricing file to the bundled table, which stays', () => {
    tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-usage-prices-')));
    const file = join(tmp, 'prices.json');
    writeFileSync(file, JSON.stringify({ 'gpt-x': { input: 2, output: 10, cacheRead: 0.5 } }));

    const prices = pricesFor(file);

    expect(prices['gpt-x']).toEqual({ input: 2, output: 10, cacheRead: 0.5 });
    expect(prices['claude-sonnet-4-6']).toBeDefined();
  });

  it('prices the models of the file in a report, and the bundled Claude price stays', () => {
    tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-usage-prices-')));
    const file = join(tmp, 'prices.json');
    writeFileSync(file, JSON.stringify({ 'gpt-x': { input: 2, output: 10, cacheRead: 0.5 } }));

    const report = reportOf(
      collectionOf([
        eventOf({ model: 'gpt-x', agent: 'codex', input: 1000, output: 150, cacheRead: 1200 }),
        eventOf({ model: 'claude-sonnet-4-6', input: 1000 }),
      ]),
      optionsOf({ by: ['model'], prices: pricesFor(file) }),
    );

    const costOfModel = (model: string) => report.rows.find((row) => row.model === model)?.costUsd;
    expect(costOfModel('gpt-x')).toBeCloseTo(0.0041, 10);
    expect(costOfModel('claude-sonnet-4-6')).toBeCloseTo(0.003, 10);
    expect(report.unpricedModels).toEqual([]);
  });

  it('throws on a malformed pricing file', () => {
    tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-usage-prices-')));
    const file = join(tmp, 'prices.json');
    writeFileSync(file, '[]');

    expect(() => pricesFor(file)).toThrow('pricing file must be a JSON object keyed by model');
  });
});
