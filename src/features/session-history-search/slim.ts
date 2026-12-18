import { createReadStream } from 'fs';
import { createInterface } from 'readline';
import { redactTokens } from '../../notifications/redact.js';

/** Longest argument shown for one tool call. */
const TOOL_ARGUMENT_CHARS = 120;

type TranscriptEntry = Record<string, unknown>;

function compactWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Parsed entries of a JSONL transcript, read line by line. Malformed lines are skipped. */
export async function* readTranscriptEntries(filePath: string): AsyncGenerator<TranscriptEntry> {
  const stream = createReadStream(filePath, { encoding: 'utf-8' });
  const reader = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of reader) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        yield parsed as TranscriptEntry;
      }
    }
  } finally {
    reader.close();
    stream.destroy();
  }
}

/** A main-thread user or assistant entry; side threads and meta entries are not conversation. */
function isConversationEntry(entry: TranscriptEntry): boolean {
  if (entry.isSidechain === true || entry.isMeta === true) return false;
  return entry.type === 'user' || entry.type === 'assistant';
}

function contentBlocks(entry: TranscriptEntry): unknown[] {
  const message = entry.message as { content?: unknown } | undefined;
  const content = message?.content;
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? content : [];
}

function toolLine(block: Record<string, unknown>): string {
  const name = typeof block.name === 'string' ? block.name : 'tool';
  const input = block.input && typeof block.input === 'object' ? (block.input as Record<string, unknown>) : {};
  const first = Object.values(input).find((value): value is string => typeof value === 'string');
  const argument = compactWhitespace(first ?? JSON.stringify(input)).slice(0, TOOL_ARGUMENT_CHARS);
  return `[tool] ${name}: ${argument}`;
}

/** One turn of the slimmed session, or undefined when the entry has no text to keep. */
function turnText(entry: TranscriptEntry): string | undefined {
  if (!isConversationEntry(entry)) return undefined;
  const lines: string[] = [];
  for (const raw of contentBlocks(entry)) {
    if (!raw || typeof raw !== 'object') continue;
    const block = raw as Record<string, unknown>;
    if (block.type === 'text' && typeof block.text === 'string') {
      lines.push(block.text);
    } else if (block.type === 'tool_use' && entry.type === 'assistant') {
      lines.push(toolLine(block));
    }
    // thinking blocks and tool results are not kept
  }
  const body = lines.join('\n').trim();
  if (!body) return undefined;
  return `${entry.type === 'user' ? 'User' : 'Assistant'}:\n${body}`;
}

/** The marker that stands for `omitted` turns cut before the kept tail. */
function omittedMarker(omitted: number): string {
  return omitted > 0 ? `[${omitted} earlier turns omitted]\n\n` : '';
}

/**
 * The newest turns that fit in `budget` characters, marker included. The turn that does not
 * fit is kept only as its tail when no turn is kept yet.
 */
function keepTail(turns: string[], budget: number): string {
  const kept: string[] = [];
  let size = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    // Including turn i means turns 0..i-1 are omitted, so the marker is the one for i.
    const joiner = kept.length > 0 ? 2 : 0;
    const room = budget - omittedMarker(i).length - size - joiner;
    if (turns[i].length <= room) {
      kept.unshift(turns[i]);
      size += joiner + turns[i].length;
      continue;
    }
    if (kept.length === 0 && room > 0) kept.unshift(turns[i].slice(-room));
    break;
  }
  const omitted = turns.length - kept.length;
  return omittedMarker(omitted) + kept.join('\n\n');
}

/**
 * The text of a session for a reader that has to fit `budget` characters: user and assistant text,
 * one line per tool call, no thinking, tool results or side threads. Secrets are redacted per turn
 * before the budget is applied, so a cut never leaves a key that was whole before it.
 */
export async function slimSession(filePath: string, budget: number): Promise<string> {
  const turns: string[] = [];
  for await (const entry of readTranscriptEntries(filePath)) {
    const turn = turnText(entry);
    if (turn) turns.push(redactTokens(turn));
  }
  return keepTail(turns, budget);
}

/** The text blocks of an entry, joined; thinking, tool calls and tool results are left out. */
export function textOf(entry: TranscriptEntry): string {
  return contentBlocks(entry)
    .flatMap((raw) => {
      const block = raw as Record<string, unknown> | undefined;
      return block?.type === 'text' && typeof block.text === 'string' ? [block.text] : [];
    })
    .join('\n')
    .trim();
}

/** The text of the last assistant turn that has text, redacted. */
export async function lastAssistantText(filePath: string): Promise<string | undefined> {
  let last: string | undefined;
  for await (const entry of readTranscriptEntries(filePath)) {
    if (!isConversationEntry(entry) || entry.type !== 'assistant') continue;
    const text = textOf(entry);
    if (text) last = text;
  }
  return last === undefined ? undefined : redactTokens(last);
}
