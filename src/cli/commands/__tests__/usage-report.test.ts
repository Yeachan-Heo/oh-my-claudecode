import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UsageEvent } from '../../../features/usage-report/codex-usage.js';
import { collectUsage, type UsageCollection } from '../../../features/usage-report/collect.js';
import { usageReportCommand } from '../usage-report.js';

vi.mock('../../../features/usage-report/collect.js', () => ({
  collectUsage: vi.fn(),
  projectOf: (cwd: string): string => (cwd.includes('other') ? 'other' : 'app'),
}));

interface ReportJson {
  by: string[];
  rows: { project?: string; agent?: string; costUsd: number | null }[];
}

function eventOf(cwd: string, input: number): UsageEvent {
  return {
    key: `k-${cwd}-${input}`,
    ts: new Date().toISOString(),
    cwd,
    agent: 'claude',
    model: 'claude-sonnet-4-6',
    input,
    output: 0,
    cacheCreation: 0,
    cacheCreation5m: 0,
    cacheRead: 0,
  };
}

function collectionOf(events: UsageEvent[]): UsageCollection {
  return { events, undated: { rows: 0, tokens: 0 }, warnings: [], notRead: 0 };
}

const PRICING_ENV = 'OMC_PRICING_FILE';
let savedPricing: string | undefined;
let tmp: string;

beforeEach(() => {
  savedPricing = process.env[PRICING_ENV];
  delete process.env[PRICING_ENV];
  tmp = mkdtempSync(join(tmpdir(), 'omc-usage-command-'));
  vi.mocked(collectUsage).mockReset();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  if (savedPricing === undefined) delete process.env[PRICING_ENV];
  else process.env[PRICING_ENV] = savedPricing;
  rmSync(tmp, { recursive: true, force: true });
});

describe('usageReportCommand', () => {
  it('refuses a --since it cannot read, before reading any transcript', async () => {
    expect(await usageReportCommand({ since: 'banana', by: 'day,project,agent' })).toBe(2);

    expect(String(vi.mocked(console.error).mock.calls[0][0])).toBe('omc usage: Invalid --since: banana');
    expect(collectUsage).not.toHaveBeenCalled();
  });

  it('refuses a --by field that is not one', async () => {
    expect(await usageReportCommand({ since: '7d', by: 'day,bogus' })).toBe(2);

    expect(String(vi.mocked(console.error).mock.calls[0][0])).toBe('omc usage: Unknown field: bogus');
    expect(collectUsage).not.toHaveBeenCalled();
  });

  it('refuses a malformed OMC_PRICING_FILE', async () => {
    const file = join(tmp, 'prices.json');
    writeFileSync(file, '[]');
    process.env[PRICING_ENV] = file;

    expect(await usageReportCommand({ since: '7d', by: 'day' })).toBe(2);

    expect(String(vi.mocked(console.error).mock.calls[0][0])).toContain('pricing file must be a JSON object keyed by model');
  });

  it('prints the report as JSON, priced at the bundled list prices', async () => {
    vi.mocked(collectUsage).mockResolvedValue(collectionOf([eventOf('/work/app', 1_000_000)]));

    expect(await usageReportCommand({ since: '7d', by: 'day,agent', json: true })).toBe(0);

    expect(collectUsage).toHaveBeenCalledWith({ sinceMs: expect.any(Number) });
    const report = JSON.parse(String(vi.mocked(console.log).mock.calls[0][0])) as ReportJson;
    expect(report.by).toEqual(['day', 'agent']);
    expect(report.rows).toHaveLength(1);
    expect(report.rows[0].agent).toBe('claude');
    expect(report.rows[0].costUsd).toBeGreaterThan(0);
  });

  it('counts only the project of the directory given by --project', async () => {
    vi.mocked(collectUsage).mockResolvedValue(collectionOf([eventOf('/work/app', 1), eventOf('/work/other', 2)]));

    expect(await usageReportCommand({ since: '7d', by: 'project', project: '/work/other', json: true })).toBe(0);

    const report = JSON.parse(String(vi.mocked(console.log).mock.calls[0][0])) as ReportJson;
    expect(report.rows.map((row) => row.project)).toEqual(['other']);
  });

  it('reads a date without a time from midnight of this computer', async () => {
    vi.mocked(collectUsage).mockResolvedValue(collectionOf([]));

    expect(await usageReportCommand({ since: '2026-12-30', by: 'day' })).toBe(0);

    expect(collectUsage).toHaveBeenCalledWith({ sinceMs: new Date(2026, 11, 30).getTime() });
  });

  it('prints the date of an empty window and exits 0', async () => {
    vi.mocked(collectUsage).mockResolvedValue(collectionOf([]));

    expect(await usageReportCommand({ since: '7d', by: 'day' })).toBe(0);

    expect(String(vi.mocked(console.log).mock.calls[0][0])).toMatch(/^No usage since \d{4}-\d{2}-\d{2}\.$/);
  });
});
