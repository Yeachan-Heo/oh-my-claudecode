/**
 * The report_metric MCP tool: its shape checks, its replies, and the opt-in registration
 * (OMC_REPORT_METRIC=1) together with OMC_DISABLE_TOOLS.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { reportMetricTool } from '../tools/report-metric-tools.js';

const SAVED = process.env.OMC_REPORT_METRIC;

async function loadRegistry(reportMetric: string | undefined) {
  if (reportMetric === undefined) delete process.env.OMC_REPORT_METRIC;
  else process.env.OMC_REPORT_METRIC = reportMetric;
  vi.resetModules();
  return import('../mcp/tool-registry.js');
}

afterEach(() => {
  if (SAVED === undefined) delete process.env.OMC_REPORT_METRIC;
  else process.env.OMC_REPORT_METRIC = SAVED;
  vi.resetModules();
});

const call = (args: Record<string, unknown>) => reportMetricTool.handler(args) as Promise<{
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}>;

const chart = (overrides: Record<string, unknown> = {}) => ({
  title: 'Tokens by model',
  rows: [{ label: 'opus', value: 10 }, { label: 'haiku', value: 5 }],
  ...overrides,
});

describe('report_metric shape checks', () => {
  it('accepts a valid chart and confirms it without echoing the chart data', async () => {
    const reply = await call(chart());
    expect(reply.isError).toBeUndefined();
    expect(reply.content[0].text.length).toBeLessThanOrEqual(120);
    expect(reply.content[0].text).not.toContain('Tokens by model');
    expect(reply.content[0].text).not.toContain('opus');
  });

  it('refuses nine rows (at most eight)', async () => {
    const rows = Array.from({ length: 9 }, (_, i) => ({ label: `r${i}`, value: i }));
    expect((await call(chart({ rows }))).isError).toBe(true);
  });

  it('refuses a negative value', async () => {
    expect((await call(chart({ rows: [{ label: 'a', value: -1 }] }))).isError).toBe(true);
  });

  it('refuses a value sent as text and a value that is not finite', async () => {
    expect((await call(chart({ rows: [{ label: 'a', value: '10' }] }))).isError).toBe(true);
    expect((await call(chart({ rows: [{ label: 'a', value: Infinity }] }))).isError).toBe(true);
  });

  it('refuses a title of 81 characters and a label of 33 characters', async () => {
    expect((await call(chart({ title: 'x'.repeat(81) }))).isError).toBe(true);
    expect((await call(chart({ rows: [{ label: 'x'.repeat(33), value: 1 }] }))).isError).toBe(true);
  });

  it('refuses a title or label that the cleaning leaves empty, because the hook would drop that chart', async () => {
    expect((await call(chart({ title: '\u001b[31m' }))).isError).toBe(true);
    expect((await call(chart({ rows: [{ label: '\u0001', value: 1 }] }))).isError).toBe(true);
  });

  it('refuses an empty title and an empty list of rows', async () => {
    expect((await call(chart({ title: '   ' }))).isError).toBe(true);
    expect((await call(chart({ rows: [] }))).isError).toBe(true);
  });
});

describe('report_metric registration', () => {
  it('is not registered without OMC_REPORT_METRIC=1', async () => {
    const registry = await loadRegistry(undefined);
    expect(registry.allTools.some((t) => t.name === 'report_metric')).toBe(false);
    expect(registry.buildListToolsResponse().tools.some((t) => t.name === 'report_metric')).toBe(false);
  });

  it('is not registered for any value other than 1', async () => {
    const registry = await loadRegistry('true');
    expect(registry.allTools.some((t) => t.name === 'report_metric')).toBe(false);
  });

  it('is registered with OMC_REPORT_METRIC=1 under its own category and with its schema', async () => {
    const registry = await loadRegistry('1');
    const entry = registry.allTools.find((t) => t.name === 'report_metric');
    expect(entry).toBeDefined();
    expect(entry?.category).toBe('report-metric');
    const listed = registry.buildListToolsResponse().tools.find((t) => t.name === 'report_metric');
    expect(listed).toBeDefined();
    const props = listed!.inputSchema.properties as Record<string, any>;
    expect(props.title.type).toBe('string');
    expect(props.rows.type).toBe('array');
  });

  it('is in the exported aggregate allCustomTools only with the switch', async () => {
    await loadRegistry(undefined);
    const off = await import('../tools/index.js');
    expect(off.allCustomTools.map((t) => t.name)).not.toContain('report_metric');
    process.env.OMC_REPORT_METRIC = '1';
    vi.resetModules();
    const on = await import('../tools/index.js');
    expect(on.allCustomTools.map((t) => t.name)).toContain('report_metric');
  }, 30_000);

  it('lists report_metric exactly once in allCustomTools with OMC_REPORT_METRIC=1', async () => {
    process.env.OMC_REPORT_METRIC = '1';
    vi.resetModules();
    const aggregate = await import('../tools/index.js');
    expect(aggregate.allCustomTools.filter((t) => t.name === 'report_metric')).toHaveLength(1);
  }, 30_000);

  it('is in the in-process server names with the switch, and includeReportMetric:false leaves it out', async () => {
    process.env.OMC_REPORT_METRIC = '1';
    vi.resetModules();
    const server = await import('../mcp/omc-tools-server.js');
    expect(server.omcToolNames).toContain('mcp__t__report_metric');
    expect(server.getOmcToolNames({ includeReportMetric: false })).not.toContain('mcp__t__report_metric');
    expect(server.getOmcToolNames()).toContain('mcp__t__report_metric');
  }, 30_000);

  it('OMC_DISABLE_TOOLS=report-metric hides it again', async () => {
    const registry = await loadRegistry('1');
    const listed = registry.buildListToolsResponse('report-metric').tools.map((t) => t.name);
    expect(listed).not.toContain('report_metric');
  });
});
