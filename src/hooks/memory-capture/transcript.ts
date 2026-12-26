/**
 * Reads the new lines of a session transcript (JSONL) and picks the user's words and the trigger lines out of them.
 */

import { closeSync, openSync, readSync, statSync } from 'node:fs';

/** The longest candidate text, in characters. */
export const MAX_CANDIDATE_CHARS = 500;
/** One run reads at most this many bytes of the transcript: a long backlog keeps its last part only. */
export const MAX_READ_BYTES = 8 * 1024 * 1024;

/** Host blocks inside a user message: they are not the user's words, so they are cut before anything else is read. A closing tag may carry attributes (`</pasted_content id="...">`). */
const HOST_TAGS = [
  'system-reminder',
  'recalled-memory',
  'command-name',
  'command-message',
  'command-args',
  'local-command-stdout',
  'local-command-stderr',
  'task-notification',
  'teammate-message',
  'pasted_content',
  'bash-input',
  'bash-stdout',
  'bash-stderr',
  'local-command-caveat',
];
const HOST_BLOCK = new RegExp(`<(${HOST_TAGS.join('|')})\\b[^>]*>[\\s\\S]*?</\\1\\b[^>]*>`, 'g');
/** A host block the host never closed (cut by the host or by a size limit): everything from its opening tag is host text. */
const HOST_OPEN_TO_END = new RegExp(`<(${HOST_TAGS.join('|')})\\b[^>]*>[\\s\\S]*$`);

/** Messages that start with one of these are notices of the host or the desktop app, not the user's words (as in hooks/jev-compaction.mjs). */
const NOT_USER_PREFIXES = [
  'Base directory for this skill:',
  'Caveat:',
  '[Request interrupted',
  'This session is being continued from a previous conversation',
  '<side-sessions-event>',
  '<ci-monitor-event>',
  '<scheduled-task',
  '<cross-session-message',
  'Another Claude session sent a message:',
  'Stop hook feedback:',
  '<channel',
];

export interface TranscriptChunk {
  /** The complete lines read, without the empty ones. */
  lines: string[];
  /** The byte offset at which each line of `lines` starts. */
  starts: number[];
  /** The byte offset after the last complete line; the next run starts here. */
  offset: number;
  /** True when the read began after `offset` because the backlog was longer than maxBytes. */
  capped: boolean;
}

/**
 * The complete lines of the transcript after `offset`. A last line without its newline is read by a later run,
 * when it is complete. A transcript that became shorter than `offset` has nothing new: the offset moves to its end.
 * A backlog longer than `maxBytes` is read from its last `maxBytes` only, from the first line break in that window.
 */
export function readTranscriptLines(path: string, offset: number, maxBytes: number = MAX_READ_BYTES): TranscriptChunk {
  const size = statSync(path).size;
  let start = offset > size ? size : offset;
  const capped = size - start > maxBytes;
  if (capped) start = size - maxBytes;
  const length = size - start;
  if (length === 0) return { lines: [], starts: [], offset: start, capped };

  const buffer = Buffer.alloc(length);
  const fd = openSync(path, 'r');
  let read = 0;
  try {
    while (read < length) {
      const count = readSync(fd, buffer, read, length - read, start + read);
      if (count === 0) break;
      read += count;
    }
  } finally {
    closeSync(fd);
  }

  let text = buffer.subarray(0, read);
  let base = start;
  if (capped) {
    const first = text.indexOf(0x0a);
    if (first === -1) return { lines: [], starts: [], offset: start + read, capped };
    text = text.subarray(first + 1);
    base = start + first + 1;
  }
  const lastNewline = text.lastIndexOf(0x0a);
  if (lastNewline === -1) return { lines: [], starts: [], offset: base, capped };
  const complete = text.subarray(0, lastNewline + 1);
  const lines: string[] = [];
  const starts: number[] = [];
  for (let cursor = 0; cursor < complete.length;) {
    const end = complete.indexOf(0x0a, cursor);
    const line = complete.subarray(cursor, end).toString('utf-8');
    if (line.trim() !== '') {
      lines.push(line);
      starts.push(base + cursor);
    }
    cursor = end + 1;
  }
  return { lines, starts, offset: base + lastNewline + 1, capped };
}

/** The text parts of a message content: a string, or the text blocks of a content array. */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block): block is { type: 'text'; text: string } => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n');
}

/**
 * The text of one transcript line that is a user message, as the user wrote it: no host block is cut and no filter is
 * applied. Null for lines that are not a user message, and for meta messages.
 */
export function userRawText(line: string): string | null {
  let entry: { type?: unknown; isMeta?: unknown; message?: { content?: unknown } } | null;
  try {
    entry = JSON.parse(line);
  } catch {
    return null;
  }
  if (!entry || entry.type !== 'user' || entry.isMeta === true) return null;
  return textOf(entry.message?.content);
}

/**
 * The user's words of a user message text (see userRawText), with host blocks cut. Null for empty text, pasted text,
 * notices, and messages that still mention untrusted data.
 */
export function userWordsOf(raw: string): string | null {
  const words = raw.replace(HOST_BLOCK, '').replace(HOST_OPEN_TO_END, '').trim();
  if (words === '') return null;
  if (NOT_USER_PREFIXES.some(prefix => words.startsWith(prefix))) return null;
  if (words.includes('[Pasted text') || /untrusted data/i.test(words)) return null;
  return words;
}

/**
 * The user's words of one transcript line, with host blocks cut. Null for lines that are not a user message,
 * for meta messages, pasted text, notices, and messages that still mention untrusted data.
 */
export function userWords(line: string): string | null {
  const raw = userRawText(line);
  return raw === null ? null : userWordsOf(raw);
}

export interface TriggerLine {
  /** The full trimmed line before the character cap, for checks that must see all of it. */
  full: string;
  /** The line, trimmed and cut to MAX_CANDIDATE_CHARS. */
  text: string;
  /** The text the trigger matched. */
  trigger: string;
  /** Character range of `full` in the input text. */
  start: number;
  end: number;
}

/** The lines of the user's words that match a trigger, in order. */
export function triggerLines(words: string, triggers: RegExp[]): TriggerLine[] {
  const found: TriggerLine[] = [];
  let offset = 0;
  for (const segment of words.split('\n')) {
    const raw = segment.endsWith('\r') ? segment.slice(0, -1) : segment;
    const line = raw.trim();
    if (line !== '') {
      const start = offset + (raw.length - raw.trimStart().length);
      for (const pattern of triggers) {
        const match = pattern.exec(line);
        if (match) {
          found.push({ full: line, text: line.slice(0, MAX_CANDIDATE_CHARS), trigger: match[0], start, end: start + line.length });
          break;
        }
      }
    }
    offset += segment.length + 1;
  }
  return found;
}
