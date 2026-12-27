import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { CONTEXT_FULL_PATTERN } from './classify.js';

/**
 * What the last conversation entry is: the assistant's text, a tool call that opens a window for the user to answer
 * (no result yet), an error the provider wrote into the conversation, anything else, or no transcript at all or no
 * conversation entry in its tail. An error row is 'context_full' when its text says the conversation no longer fits, and
 * 'usage_limit' when its apiError is usage_limit_reached.
 */
export type TranscriptEntry = 'assistant_text' | 'window_open' | 'api_error' | 'context_full' | 'usage_limit' | 'other' | 'none';

export interface TranscriptSnapshot {
  size: number;
  mtimeMs: number;
  lastEntry: TranscriptEntry;
}

const TAIL_BYTES = 64 * 1024;

/** Tools that open a window for the user. A call of one of them with no result after it waits for the answer. */
const OPEN_WINDOW_TOOLS: ReadonlySet<string> = new Set(['AskUserQuestion', 'ExitPlanMode']);

/** The provider marks its own error text as a synthetic assistant row: the model is '<synthetic>' (API error). */
const SYNTHETIC_MODEL = '<synthetic>';

/** The apiError of the row the provider writes when the usage limit is reached. */
const USAGE_LIMIT_ERROR = 'usage_limit_reached';

interface ContentBlock {
  type?: unknown;
  text?: unknown;
  name?: unknown;
}

/**
 * The kind of one conversation entry, or 'skip' for a bookkeeping entry. Claude Code appends bookkeeping entries
 * (last-prompt, api-request-route, cost-state, ...) after the last message of a turn. A line that does not parse may be
 * half written, so it counts as 'other'.
 */
function entryKind(line: string): TranscriptEntry | 'skip' {
  let entry: { type?: unknown; apiError?: unknown; isApiErrorMessage?: unknown; message?: { model?: unknown; content?: unknown } };
  try {
    entry = JSON.parse(line) as typeof entry;
  } catch {
    return 'other';
  }
  if (entry.type !== 'user' && entry.type !== 'assistant') return 'skip';
  if (entry.type === 'user') return 'other';
  const content = entry.message?.content;
  const blocks: ContentBlock[] = Array.isArray(content) ? (content as ContentBlock[]) : [];
  const text = blocks
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text as string)
    .join('\n');
  if (entry.apiError === USAGE_LIMIT_ERROR) return 'usage_limit';
  if (entry.isApiErrorMessage === true || entry.message?.model === SYNTHETIC_MODEL) {
    return CONTEXT_FULL_PATTERN.test(text) ? 'context_full' : 'api_error';
  }
  if (!Array.isArray(content)) return 'other';
  if (blocks.some((block) => block.type === 'tool_use' && typeof block.name === 'string' && OPEN_WINDOW_TOOLS.has(block.name))) {
    return 'window_open';
  }
  if (blocks.some((block) => block.type === 'tool_use')) return 'other';
  return text.trim() !== '' ? 'assistant_text' : 'other';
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
