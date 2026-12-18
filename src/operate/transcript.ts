import { closeSync, openSync, readSync, statSync } from 'node:fs';

/** What the last transcript entry is: the assistant's text, anything else, or no transcript at all. */
export type TranscriptEntry = 'assistant_text' | 'other' | 'none';

export interface TranscriptSnapshot {
  size: number;
  mtimeMs: number;
  lastEntry: TranscriptEntry;
}

const TAIL_BYTES = 64 * 1024;

function classifyLine(line: string | undefined): TranscriptEntry {
  if (line === undefined) return 'none';
  let entry: { type?: unknown; message?: { content?: unknown } };
  try {
    entry = JSON.parse(line) as typeof entry;
  } catch {
    return 'other';
  }
  const content = entry.message?.content;
  if (entry.type !== 'assistant' || !Array.isArray(content)) return 'other';
  const blocks = content as Array<{ type?: unknown; text?: unknown }>;
  if (blocks.some((block) => block.type === 'tool_use')) return 'other';
  return blocks.some((block) => block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '')
    ? 'assistant_text'
    : 'other';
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
    return { size: stat.size, mtimeMs: stat.mtimeMs, lastEntry: classifyLine(lines[lines.length - 1]) };
  } catch {
    return null;
  }
}
