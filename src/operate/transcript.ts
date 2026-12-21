import { closeSync, openSync, readSync, statSync } from 'node:fs';

/**
 * What the last conversation entry is: the assistant's text, anything else, or no transcript at all or no conversation
 * entry in its tail.
 */
export type TranscriptEntry = 'assistant_text' | 'other' | 'none';

export interface TranscriptSnapshot {
  size: number;
  mtimeMs: number;
  lastEntry: TranscriptEntry;
}

const TAIL_BYTES = 64 * 1024;

/**
 * The kind of one conversation entry, or 'skip' for a bookkeeping entry. Claude Code appends bookkeeping entries
 * (last-prompt, api-request-route, cost-state, ...) after the last message of a turn. A line that does not parse may be
 * half written, so it counts as 'other'.
 */
function entryKind(line: string): TranscriptEntry | 'skip' {
  let entry: { type?: unknown; message?: { content?: unknown } };
  try {
    entry = JSON.parse(line) as typeof entry;
  } catch {
    return 'other';
  }
  if (entry.type !== 'user' && entry.type !== 'assistant') return 'skip';
  if (entry.type === 'user') return 'other';
  const content = entry.message?.content;
  if (!Array.isArray(content)) return 'other';
  const blocks = content as Array<{ type?: unknown; text?: unknown }>;
  if (blocks.some((block) => block.type === 'tool_use')) return 'other';
  return blocks.some((block) => block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '')
    ? 'assistant_text'
    : 'other';
}

function lastConversationEntry(lines: string[]): TranscriptEntry {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (line === undefined) continue;
    const kind = entryKind(line);
    if (kind !== 'skip') return kind;
  }
  return 'none';
}

/** Size, modification time and the kind of the last entry of a transcript (JSONL), or null when it cannot be read. */
export function readTranscriptSnapshot(path: string | null): TranscriptSnapshot | null {
  if (!path) return null;
  try {
    const stat = statSync(path);
    const length = Math.min(stat.size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    const fd = openSync(path, 'r');
    try {
      readSync(fd, buffer, 0, length, stat.size - length);
    } finally {
      closeSync(fd);
    }
    const lines = buffer.toString('utf-8').split('\n').filter((line) => line.trim() !== '');
    return { size: stat.size, mtimeMs: stat.mtimeMs, lastEntry: lastConversationEntry(lines) };
  } catch {
    return null;
  }
}
