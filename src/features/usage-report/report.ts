import { costOf, loadPricing, priceOf, pricesFor, type ModelPrice, type PriceTable, type UsageRow } from '../../../scripts/lib/usage-ledger.mjs';
import type { UsageEvent } from './codex-usage.js';
import { projectOf, type UsageCollection } from './collect.js';

/** The fields `omc usage --by` groups by. */
export const REPORT_FIELDS = ['day', 'project', 'worktree', 'agent', 'model'] as const;
export type ReportField = (typeof REPORT_FIELDS)[number];

const UNKNOWN = '(unknown)';
const NO_MODEL = '(no model)';

/** The rates of a price that a row can need, named as the pricing file names them (cacheWrite5m falls back to cacheWrite). */
const RATE_NAMES = ['input', 'output', 'cacheWrite', 'cacheRead'] as const;
export type RateName = (typeof RATE_NAMES)[number];

/** Token sums and cost of a group. costUsd is null when no row of the group has a price; unpricedTokens counts the rows left out of it. */
export interface Amounts {
  input: number;
  output: number;
  cacheCreation: number;
  cacheRead: number;
  total: number;
  costUsd: number | null;
  unpricedTokens: number;
}

/** A group: its value for each field it groups by, and its amounts. */
export type ReportRow = Partial<Record<ReportField, string>> & Amounts;

export interface UsageReport {
  /** Start of the window, ISO 8601. */
  since: string;
  by: ReportField[];
  rows: ReportRow[];
  total: Amounts;
  /** The models of the rows without a price: the tokens of those rows, and the rates the price lacks (null when the model has no price at all). */
  unpricedModels: { model: string; tokens: number; rates: RateName[] | null }[];
  undated: UsageCollection['undated'];
  notRead: number;
}

export interface ReportOptions {
  sinceMs: number;
  by: ReportField[];
  /** The project key the rows must belong to; null for every project. */
  project: string | null;
  prices: PriceTable;
}

/** The fields of a `--by` list, in the order given and each once. Throws on a name that is not a field. */
export function fieldsOf(value: string): ReportField[] {
  const fields: ReportField[] = [];
  for (const part of value.split(',')) {
    const name = part.trim();
    if (!isReportField(name)) throw new Error(`Unknown field: ${name}`);
    if (!fields.includes(name)) fields.push(name);
  }
  return fields;
}

function isReportField(value: string): value is ReportField {
  return (REPORT_FIELDS as readonly string[]).includes(value);
}

/** The bundled prices with the models of OMC_PRICING_FILE added or replaced, so a file of Codex prices keeps the Claude prices. Throws on a malformed file. */
export function reportPricesOf(pricingFile: string | undefined): PriceTable {
  return { ...pricesFor(undefined), ...(pricingFile ? loadPricing(pricingFile) : {}) };
}

/**
 * The report of a collection: its rows grouped by `by`, sorted by day (newest first when grouped by day) and then by tokens. Each
 * row is priced on its own, since a price may depend on the size of the prompt; a group costs the sum of its priced rows.
 */
export function reportOf(collection: UsageCollection, options: ReportOptions): UsageReport {
  const projects = new Map<string, string>();
  const groups = new Map<string, ReportRow>();
  const total = amountsOf();
  const unpriced = new Map<string, { tokens: number; priced: boolean; rates: Set<RateName> }>();

  for (const event of collection.events) {
    const project = projectLabelOf(event, projects);
    if (options.project !== null && project !== options.project) continue;
    const labels = labelsOf(event, project);
    const key = options.by.map((field) => labels[field]).join('\u0000');
    let row = groups.get(key);
    if (row === undefined) {
      const picked: Partial<Record<ReportField, string>> = {};
      for (const field of options.by) picked[field] = labels[field];
      row = { ...picked, ...amountsOf() };
      groups.set(key, row);
    }
    const cost = costOf(usageRowOf(event), options.prices);
    addEvent(row, event, cost);
    addEvent(total, event, cost);
    if (cost === null) {
      const missing = missingRatesOf(event, options.prices);
      const entry = unpriced.get(labels.model) ?? { tokens: 0, priced: missing !== null, rates: new Set<RateName>() };
      entry.tokens += tokensOf(event);
      for (const rate of missing ?? []) entry.rates.add(rate);
      unpriced.set(labels.model, entry);
    }
  }

  const rows = [...groups.values()].sort((a, b) => compareRows(a, b, options.by));
  return {
    since: new Date(options.sinceMs).toISOString(),
    by: options.by,
    rows,
    total,
    unpricedModels: [...unpriced].map(([model, entry]) => ({
      model,
      tokens: entry.tokens,
      rates: entry.priced ? RATE_NAMES.filter((rate) => entry.rates.has(rate)) : null,
    })),
    undated: collection.undated,
    notRead: collection.notRead,
  };
}

/** The report as the terminal shows it: a table, the notes under it, or the line of an empty window. */
export function renderReport(report: UsageReport): string {
  if (report.rows.length === 0) {
    return [`No usage since ${localDay(Date.parse(report.since))}.`, ...notesOf(report)].join('\n');
  }
  const lines = tableOf(report);
  lines.push('', 'List prices, not a bill.');
  for (const { model, tokens, rates } of report.unpricedModels) {
    lines.push(unpricedLineOf(model, tokens, rates));
  }
  lines.push('Not counted: agents other than Claude Code and Codex, Claude calls that keep no session (such as omc cron wake calls), and work done on other computers.');
  lines.push(...notesOf(report));
  return lines.join('\n');
}

function tableOf(report: UsageReport): string[] {
  const header = [...report.by.map((field) => field.toUpperCase()), 'INPUT', 'OUTPUT', 'CACHE WRITE', 'CACHE READ', 'COST', 'TOTAL'];
  const body = report.rows.map((row) => [...report.by.map((field) => row[field] ?? ''), ...amountCells(row)]);
  const total = ['Total', ...report.by.slice(1).map(() => ''), ...amountCells(report.total)];
  const cells = [header, ...body, total];
  const widths = header.map((_, column) => Math.max(...cells.map((line) => line[column].length)));
  return cells.map((line) => line.map((cell, column) => cell.padEnd(widths[column])).join('  ').trimEnd());
}

function amountCells(amounts: Amounts): string[] {
  return [
    String(amounts.input),
    String(amounts.output),
    String(amounts.cacheCreation),
    String(amounts.cacheRead),
    costCell(amounts),
    String(amounts.total),
  ];
}

function costCell(amounts: Amounts): string {
  if (amounts.costUsd === null) return 'no price';
  return amounts.unpricedTokens > 0 ? `${usdText(amounts.costUsd)} + unpriced` : usdText(amounts.costUsd);
}

// The note of a model without a price: the rates its pricing file entry lacks, or that it has no entry, or that no row names a model.
function unpricedLineOf(model: string, tokens: number, rates: RateName[] | null): string {
  const head = `No price for: ${model} (${tokens} tokens).`;
  if (model === NO_MODEL) return `${head} These rows name no model, so no pricing file can price them.`;
  if (rates === null) return `${head} Add it to OMC_PRICING_FILE.`;
  return `${head} OMC_PRICING_FILE needs these rates for ${model}: ${rates.join(', ')}.`;
}

function notesOf(report: UsageReport): string[] {
  const notes: string[] = [];
  if (report.notRead > 0) {
    notes.push(`${report.notRead} compressed Codex ${report.notRead === 1 ? 'session was' : 'sessions were'} not read.`);
  }
  if (report.undated.rows > 0) {
    notes.push(`${report.undated.rows} rows without a time were left out (${report.undated.tokens} tokens).`);
  }
  return notes;
}

// A USD amount with four decimals; a smaller positive amount reads as below that, not as 0.
function usdText(usd: number): string {
  return usd > 0 && usd < 0.0001 ? '<$0.0001' : `$${usd.toFixed(4)}`;
}

function compareRows(a: ReportRow, b: ReportRow, by: ReportField[]): number {
  if (by.includes('day') && a.day !== b.day) return (a.day ?? '') < (b.day ?? '') ? 1 : -1;
  return b.total - a.total;
}

function labelsOf(event: UsageEvent, project: string): Record<ReportField, string> {
  return {
    day: event.ts === null ? UNKNOWN : localDay(Date.parse(event.ts)),
    project,
    worktree: event.cwd ?? UNKNOWN,
    agent: event.agent,
    model: event.model ?? NO_MODEL,
  };
}

// The project of a row, looked up once per working directory.
function projectLabelOf(event: UsageEvent, projects: Map<string, string>): string {
  if (event.cwd === null) return UNKNOWN;
  let project = projects.get(event.cwd);
  if (project === undefined) {
    project = projectOf(event.cwd);
    projects.set(event.cwd, project);
  }
  return project;
}

// The day of a time in the time zone of this computer, as YYYY-MM-DD.
function localDay(ms: number): string {
  const date = new Date(ms);
  const twoDigits = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${twoDigits(date.getMonth() + 1)}-${twoDigits(date.getDate())}`;
}

// The rates a row needs that its model lacks, in RATE_NAMES order: the same buckets and rate choice as costOf. Null when the model has no price.
function missingRatesOf(event: UsageEvent, prices: PriceTable): RateName[] | null {
  const price = priceOf(event.model, prices);
  if (price === null) return null;
  const prompt = event.input + event.cacheCreation + event.cacheRead;
  const rates: ModelPrice = price.over && prompt > price.over.threshold ? price.over : price;
  const write5m = Math.min(event.cacheCreation5m, event.cacheCreation);
  const missing: RateName[] = [];
  if (event.input > 0 && !isRate(rates.input)) missing.push('input');
  if (event.output > 0 && !isRate(rates.output)) missing.push('output');
  const writeMissing = event.cacheCreation - write5m > 0 && !isRate(rates.cacheWrite);
  if (writeMissing || (write5m > 0 && !isRate(rates.cacheWrite5m ?? rates.cacheWrite))) missing.push('cacheWrite');
  if (event.cacheRead > 0 && !isRate(rates.cacheRead)) missing.push('cacheRead');
  return missing;
}

function isRate(rate: number | undefined): boolean {
  return typeof rate === 'number' && rate >= 0;
}

function usageRowOf(event: UsageEvent): UsageRow {
  return {
    ts: event.ts,
    id: event.key,
    agent: event.agent,
    model: event.model,
    input: event.input,
    output: event.output,
    cacheCreation: event.cacheCreation,
    cacheRead: event.cacheRead,
    cacheCreation5m: event.cacheCreation5m,
  };
}

function tokensOf(event: UsageEvent): number {
  return event.input + event.output + event.cacheCreation + event.cacheRead;
}

function amountsOf(): Amounts {
  return { input: 0, output: 0, cacheCreation: 0, cacheRead: 0, total: 0, costUsd: null, unpricedTokens: 0 };
}

function addEvent(amounts: Amounts, event: UsageEvent, cost: number | null): void {
  const tokens = tokensOf(event);
  amounts.input += event.input;
  amounts.output += event.output;
  amounts.cacheCreation += event.cacheCreation;
  amounts.cacheRead += event.cacheRead;
  amounts.total += tokens;
  if (cost === null) amounts.unpricedTokens += tokens;
  else amounts.costUsd = (amounts.costUsd ?? 0) + cost;
}
