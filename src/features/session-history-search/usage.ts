import { isMainRecord, type TranscriptRecord } from './transcript.js';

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

const USAGE_FIELDS: ReadonlyArray<keyof UsageTotals> = [
  'input_tokens',
  'output_tokens',
  'cache_creation_input_tokens',
  'cache_read_input_tokens',
];

export function zeroUsage(): UsageTotals {
  return { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
}

export function addUsage(total: UsageTotals, usage: Record<string, unknown>): void {
  for (const field of USAGE_FIELDS) {
    const value = usage[field];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) total[field] += value;
  }
}

// Sums the usage of the assistant rows per model. A message id that was already counted adds nothing, so a message
// written again (after a resume, or once per content block) counts once.
export function usageOf(sessionId: string, records: TranscriptRecord[]): SessionUsage {
  const counted = new Set<string>();
  const models: Record<string, UsageTotals> = {};
  let subagents: UsageTotals | null = null;
  for (const record of records) {
    if (record.usage === null) continue;
    if (record.messageId !== null) {
      if (counted.has(record.messageId)) continue;
      counted.add(record.messageId);
    }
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

function formatTotals(totals: UsageTotals): string {
  return `input ${totals.input_tokens}, output ${totals.output_tokens}, cache creation ${totals.cache_creation_input_tokens}, cache read ${totals.cache_read_input_tokens}`;
}

export function formatUsage(sessions: SessionUsage[]): string {
  const blocks = sessions.map((session) => {
    const lines = [session.sessionId];
    const models = Object.entries(session.models);
    if (models.length === 0 && session.subagents === null) lines.push('  no usage rows');
    for (const [model, totals] of models) lines.push(`  ${model}: ${formatTotals(totals)}`);
    if (session.subagents) lines.push(`  subagents: ${formatTotals(session.subagents)}`);
    return lines.join('\n');
  });
  return blocks.join('\n\n');
}
