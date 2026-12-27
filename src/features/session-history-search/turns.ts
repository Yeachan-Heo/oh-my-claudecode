import { isMainRecord, type TranscriptRecord } from './transcript.js';

export interface TurnRow {
  index: number;
  toolCalls: number;
  responseChars: number;
}

export interface SubagentRow {
  toolCalls: number;
  responseChars: number;
}

export interface TurnsReport {
  turns: TurnRow[];
  // Work of subagents (sidechain rows and subagent transcripts) is a separate position; null when there is none.
  subagents: SubagentRow | null;
}

// One turn starts at each prompt of the main transcript. Its tool calls and assistant text up to the next prompt
// belong to it.
export function turnsOf(records: TranscriptRecord[]): TurnsReport {
  const turns: TurnRow[] = [];
  const subagents: SubagentRow = { toolCalls: 0, responseChars: 0 };
  let hasSubagents = false;
  let current: TurnRow | null = null;
  for (const record of records) {
    if (!isMainRecord(record)) {
      hasSubagents = true;
      for (const entry of record.entries) {
        if (entry.kind === 'tool_use') subagents.toolCalls += 1;
        if (entry.kind === 'text') subagents.responseChars += entry.chars;
      }
      continue;
    }
    if (record.entries.some((entry) => entry.kind === 'user')) {
      current = { index: turns.length + 1, toolCalls: 0, responseChars: 0 };
      turns.push(current);
      continue;
    }
    if (current === null) continue;
    for (const entry of record.entries) {
      if (entry.kind === 'tool_use') current.toolCalls += 1;
      if (entry.kind === 'text') current.responseChars += entry.chars;
    }
  }
  return { turns, subagents: hasSubagents ? subagents : null };
}

export function formatTurns(report: TurnsReport): string {
  const lines = report.turns.map((turn) => `Turn ${turn.index}: ${turn.toolCalls} tool calls, ${turn.responseChars} response chars`);
  if (report.subagents) {
    lines.push(`Subagents: ${report.subagents.toolCalls} tool calls, ${report.subagents.responseChars} response chars`);
  }
  return lines.join('\n');
}
