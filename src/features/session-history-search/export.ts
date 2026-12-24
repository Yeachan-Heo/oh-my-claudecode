import type { TranscriptRecord } from './transcript.js';

// Tool results longer than this are cut in the export unless the full result is asked for.
export const RESULT_LIMIT_CHARS = 2000;

export type ExportItem =
  | { kind: 'assistant'; text: string }
  | { kind: 'tool'; text: string }
  | { kind: 'result'; text: string };

export interface ExportTurn {
  index: number;
  user: string;
  items: ExportItem[];
}

function cutResult(text: string, full: boolean): string {
  if (full || text.length <= RESULT_LIMIT_CHARS) return text;
  return `${text.slice(0, RESULT_LIMIT_CHARS)}\n[${text.length - RESULT_LIMIT_CHARS} more characters cut]`;
}

// Turns of the records (main transcript). Thinking blocks carry no text in the reader, so they never reach the export.
export function exportTurns(records: TranscriptRecord[], full: boolean): ExportTurn[] {
  const turns: ExportTurn[] = [];
  let current: ExportTurn | null = null;
  for (const record of records) {
    if (record.entries.some((entry) => entry.kind === 'user')) {
      const user = record.entries
        .filter((entry) => entry.kind === 'user' && entry.text !== null)
        .map((entry) => entry.text)
        .join('\n');
      current = { index: turns.length + 1, user, items: [] };
      turns.push(current);
      continue;
    }
    if (current === null) continue;
    for (const entry of record.entries) {
      if (entry.kind === 'text' && entry.text) {
        current.items.push({ kind: 'assistant', text: entry.text });
      } else if (entry.kind === 'tool_use') {
        // A tool call is one line in the markdown: a line break or a control character in its target becomes a space.
        const target = (entry.target ?? '').replace(/[\p{Cc}\s]+/gu, ' ').trim();
        current.items.push({ kind: 'tool', text: target ? `${entry.tool} ${target}` : `${entry.tool}` });
      } else if (entry.kind === 'tool_result' && entry.text) {
        current.items.push({ kind: 'result', text: cutResult(entry.text, full) });
      }
    }
  }
  return turns;
}

export function toMarkdown(sessionId: string, turns: ExportTurn[]): string {
  const lines = [`# Session ${sessionId}`, ''];
  for (const turn of turns) {
    lines.push(`## Turn ${turn.index}`, '', `User: ${turn.user}`, '');
    for (const item of turn.items) {
      if (item.kind === 'assistant') {
        lines.push(`Assistant: ${item.text}`, '');
      } else if (item.kind === 'tool') {
        lines.push(`- Tool: ${item.text}`);
      } else {
        lines.push(...item.text.split('\n').map((line) => `> ${line}`), '');
      }
    }
  }
  return `${lines.join('\n').trimEnd()}\n`;
}
