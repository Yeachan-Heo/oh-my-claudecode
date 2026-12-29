import { isMainRecord, type TranscriptRecord } from './transcript.js';
import type { CostOf, CostRow } from '../usage-ledger/index.js';

export interface UsageTotals {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
}

export interface SessionUsage {
  sessionId: string;
  models: Record<string, UsageTotals>;
  // Usage of subagents (sidechain rows and subagent transcripts); null when there is none.
  subagents: UsageTotals | null;
}

// Names the provider of a model id (see providerLookupOf in the session usage command).
export type ProviderOf = (model: string) => string;

// Cost at list prices, added by `--cost`. A model with tokens and no price has `null`, never 0.
export interface SessionCost {
  // USD of each main model; null when a message of it has tokens and no price.
  models: Record<string, number | null>;
  // Tokens and USD of each subagent model; the same null rule.
  subagents: Record<string, { tokens: UsageTotals; usd: number | null }>;
  // Provider of each main and subagent model, by model id.
  providers: Record<string, string>;
  // USD of the priced messages: a lower bound when partial is true.
  total: number;
  // True when a message with tokens has no price.
  partial: boolean;
}

// A session as `omc session usage` prints it. `cost` and `hookChars` are set only with --cost; `cost` is null when the session has no usage rows.
export interface SessionReport extends SessionUsage {
  cost?: SessionCost | null;
  // Characters of the hook text added to the context, main and subagent records (see hookCharsOf).
  hookChars?: number;
}

const USAGE_FIELDS: ReadonlyArray<keyof UsageTotals> = [
  'input_tokens',
  'output_tokens',
  'cache_creation_input_tokens',
  'cache_read_input_tokens',
];

export function zeroUsage(): UsageTotals {
  return { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
}

// A token count as the transcript wrote it: a finite non-negative number, else 0.
function countOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

export function addUsage(total: UsageTotals, usage: Record<string, unknown>): void {
  for (const field of USAGE_FIELDS) total[field] += countOf(usage[field]);
}

type UsageRecord = TranscriptRecord & { usage: Record<string, unknown> };

// The rows that count. A message id keeps its last row: a message written again (after a resume, or once per content
// block) carries its newest usage. A row without a message id always counts.
export function countedRecords(records: TranscriptRecord[]): UsageRecord[] {
  const lastOf = new Map<string, number>();
  records.forEach((record, index) => {
    if (record.usage !== null && record.messageId !== null) lastOf.set(record.messageId, index);
  });
  return records.filter((record, index): record is UsageRecord => record.usage !== null
    && (record.messageId === null || lastOf.get(record.messageId) === index));
}

// Sums the usage of the counted rows per model.
export function usageOf(sessionId: string, records: TranscriptRecord[]): SessionUsage {
  const models: Record<string, UsageTotals> = {};
  let subagents: UsageTotals | null = null;
  for (const record of countedRecords(records)) {
    if (isMainRecord(record)) {
      const model = record.model ?? 'unknown';
      const total = models[model] ?? zeroUsage();
      addUsage(total, record.usage);
      models[model] = total;
    } else {
      subagents ??= zeroUsage();
      addUsage(subagents, record.usage);
    }
  }
  return { sessionId, models, subagents };
}

// The counted row as the price table reads it. The 5-minute part of a cache write comes from cache_creation when the transcript has it.
function costRowOf(record: UsageRecord): CostRow {
  const cache = record.usage.cache_creation;
  const ephemeral5m = typeof cache === 'object' && cache !== null ? (cache as Record<string, unknown>).ephemeral_5m_input_tokens : undefined;
  return {
    model: record.model,
    input: countOf(record.usage.input_tokens),
    output: countOf(record.usage.output_tokens),
    cacheCreation: countOf(record.usage.cache_creation_input_tokens),
    cacheRead: countOf(record.usage.cache_read_input_tokens),
    cacheCreation5m: countOf(ephemeral5m),
  };
}

// USD of one row: 0 when it has no tokens (whatever its model), null when it has tokens and no price.
function usdOf(row: CostRow, costOf: CostOf): number | null {
  const tokens = row.input + row.output + row.cacheCreation + row.cacheRead;
  return tokens === 0 ? 0 : costOf(row);
}

// Adds a row's USD to a sum; a null (no price) makes the sum null.
function addUsd(sum: number | null, usd: number | null): number | null {
  return sum === null || usd === null ? null : sum + usd;
}

// Cost of a session at list prices, from the same counted rows usageOf sums. null when the session has no usage rows.
export function costOfSession(records: TranscriptRecord[], costOf: CostOf, providerOf: ProviderOf): SessionCost | null {
  const counted = countedRecords(records);
  if (counted.length === 0) return null;
  const models: Record<string, number | null> = {};
  const subagents: Record<string, { tokens: UsageTotals; usd: number | null }> = {};
  let total = 0;
  let partial = false;
  for (const record of counted) {
    const usd = usdOf(costRowOf(record), costOf);
    if (usd === null) partial = true;
    else total += usd;
    const model = record.model ?? 'unknown';
    if (isMainRecord(record)) {
      const previous = Object.hasOwn(models, model) ? models[model] : 0;
      models[model] = addUsd(previous, usd);
    } else {
      const entry: { tokens: UsageTotals; usd: number | null } = Object.hasOwn(subagents, model) ? subagents[model] : { tokens: zeroUsage(), usd: 0 };
      addUsage(entry.tokens, record.usage);
      entry.usd = addUsd(entry.usd, usd);
      subagents[model] = entry;
    }
  }
  const providers: Record<string, string> = {};
  for (const model of [...Object.keys(models), ...Object.keys(subagents)]) providers[model] = providerOf(model);
  return { models, subagents, providers, total, partial };
}

// Characters of the hook text that entered the context: the 'hook' entries of the records, which are never counted as usage.
export function hookCharsOf(records: TranscriptRecord[]): number {
  let total = 0;
  for (const record of records) {
    for (const entry of record.entries) if (entry.kind === 'hook') total += entry.chars;
  }
  return total;
}

function formatTotals(totals: UsageTotals): string {
  return `input ${totals.input_tokens}, output ${totals.output_tokens}, cache creation ${totals.cache_creation_input_tokens}, cache read ${totals.cache_read_input_tokens}`;
}

// A USD amount with four decimals; a smaller positive amount reads as below that, not as 0.
function formatUsd(usd: number): string {
  return usd > 0 && usd < 0.0001 ? '<$0.0001' : `$${usd.toFixed(4)}`;
}

function formatCost(cost: SessionCost | null): string[] {
  if (cost === null) return ['  cost: no data'];
  const partial = cost.partial ? ', partial (a model with tokens has no price)' : '';
  const lines = [`  cost (list prices, not a bill): total ${formatUsd(cost.total)}${partial}`];
  for (const [model, usd] of Object.entries(cost.models)) {
    lines.push(`    ${model}: ${usd === null ? 'no price' : formatUsd(usd)} [${cost.providers[model]}]`);
  }
  for (const [model, entry] of Object.entries(cost.subagents)) {
    lines.push(`    subagent ${model}: ${formatTotals(entry.tokens)}, ${entry.usd === null ? 'no price' : formatUsd(entry.usd)} [${cost.providers[model]}]`);
  }
  return lines;
}

function formatSession(session: SessionReport): string {
  const lines = [session.sessionId];
  const models = Object.entries(session.models);
  if (models.length === 0 && session.subagents === null) lines.push('  no usage rows');
  for (const [model, totals] of models) lines.push(`  ${model}: ${formatTotals(totals)}`);
  if (session.subagents) lines.push(`  subagents: ${formatTotals(session.subagents)}`);
  if (session.hookChars !== undefined) lines.push(`  hook context: ${session.hookChars} characters`);
  if (session.cost !== undefined) lines.push(...formatCost(session.cost));
  return lines.join('\n');
}

export function formatUsage(sessions: SessionReport[]): string {
  return sessions.map(formatSession).join('\n\n');
}
