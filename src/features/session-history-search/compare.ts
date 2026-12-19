import { usageOf, type SessionUsage, type UsageTotals } from './usage.js';
import type { TranscriptRecord } from './transcript.js';
import { turnsOf } from './turns.js';

export interface SessionSummary {
  turns: number;
  durationSeconds: number;
  tokens: number;
  tools: Record<string, number>;
}

export interface CompareRow {
  metric: string;
  a: number;
  b: number;
  delta: number;
}

function tokensOf(usage: SessionUsage): number {
  const totals: UsageTotals[] = Object.values(usage.models);
  if (usage.subagents) totals.push(usage.subagents);
  return totals.reduce((sum, item) => sum + item.input_tokens + item.output_tokens + item.cache_creation_input_tokens + item.cache_read_input_tokens, 0);
}

// Counts for one session: turns of the main transcript, the span from its first to its last timestamp, tokens and
// tool calls per tool name. Subagent records are counted in tokens and tool calls.
export function summarize(sessionId: string, records: TranscriptRecord[]): SessionSummary {
  const tools: Record<string, number> = {};
  let first = Number.POSITIVE_INFINITY;
  let last = Number.NEGATIVE_INFINITY;
  for (const record of records) {
    // A timestamp that does not parse is left out of the span; timeOf's 0 is only for sorting.
    const time = record.ts === null ? Number.NaN : Date.parse(record.ts);
    if (Number.isFinite(time)) {
      first = Math.min(first, time);
      last = Math.max(last, time);
    }
    for (const entry of record.entries) {
      if (entry.kind !== 'tool_use' || entry.tool === null) continue;
      tools[entry.tool] = (tools[entry.tool] ?? 0) + 1;
    }
  }
  return {
    turns: turnsOf(records).turns.length,
    durationSeconds: Number.isFinite(first) ? Math.round((last - first) / 1000) : 0,
    tokens: tokensOf(usageOf(sessionId, records)),
    tools,
  };
}

// Rows of the comparison, b minus a. Tool rows are the union of the tool names of both sessions, sorted by name.
export function compareRows(a: SessionSummary, b: SessionSummary): CompareRow[] {
  const row = (metric: string, left: number, right: number): CompareRow => ({ metric, a: left, b: right, delta: right - left });
  const toolNames = [...new Set([...Object.keys(a.tools), ...Object.keys(b.tools)])].sort();
  return [
    row('turns', a.turns, b.turns),
    row('duration_seconds', a.durationSeconds, b.durationSeconds),
    row('tokens', a.tokens, b.tokens),
    ...toolNames.map((name) => row(`tool:${name}`, a.tools[name] ?? 0, b.tools[name] ?? 0)),
  ];
}

export function formatCompare(idA: string, idB: string, rows: CompareRow[]): string {
  const width = Math.max(...rows.map((item) => item.metric.length), 'metric'.length);
  const lines = [`${'metric'.padEnd(width)}  ${idA}  ${idB}  delta`];
  for (const item of rows) {
    lines.push(`${item.metric.padEnd(width)}  ${String(item.a)}  ${String(item.b)}  ${item.delta >= 0 ? '+' : ''}${item.delta}`);
  }
  return lines.join('\n');
}
