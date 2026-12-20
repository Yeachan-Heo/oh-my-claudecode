/**
 * Reads the new lines of a session transcript (JSONL) and picks the user's words and the trigger lines out of them.
 */

import { closeSync, openSync, readSync, statSync } from 'node:fs';

/** The longest candidate text, in characters. */
export const MAX_CANDIDATE_CHARS = 500;

/** Host blocks inside a user message: they are not the user's words, so they are cut before anything else is read. */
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
];
const HOST_BLOCK = new RegExp(`<(${HOST_TAGS.join('|')})\\b[^>]*>[\\s\\S]*?</\\1>`, 'g');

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
];

export interface TranscriptChunk {
  /** The complete lines read, without the empty ones. */
  lines: string[];
  /** The byte offset after the last complete line; the next run starts here. */
  offset: number;
}

/**
 * The complete lines of the transcript after `offset`. A last line without its newline is read by a later run,
 * when it is complete. A transcript that became shorter than `offset` has nothing new: the offset moves to its end.
 */
export function readTranscriptLines(path: string, offset: number): TranscriptChunk {
  const size = statSync(path).size;
  const start = offset > size ? size : offset;
  const length = size - start;
  if (length === 0) return { lines: [], offset: start };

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

  const lastNewline = buffer.subarray(0, read).lastIndexOf(0x0a);
  if (lastNewline === -1) return { lines: [], offset: start };
  const lines = buffer.subarray(0, lastNewline + 1).toString('utf-8').split('\n').filter(line => line.trim() !== '');
  return { lines, offset: start + lastNewline + 1 };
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
 * The user's words of one transcript line, with host blocks cut. Null for lines that are not a user message,
 * for meta messages, pasted text, notices, and messages that still mention untrusted data.
 */
export function userWords(line: string): string | null {
  let entry: { type?: unknown; isMeta?: unknown; message?: { content?: unknown } } | null;
  try {
    entry = JSON.parse(line);
  } catch {
    return null;
  }
  if (!entry || entry.type !== 'user' || entry.isMeta === true) return null;

  const words = textOf(entry.message?.content).replace(HOST_BLOCK, '').trim();
  if (words === '') return null;
  if (NOT_USER_PREFIXES.some(prefix => words.startsWith(prefix))) return null;
  if (words.includes('[Pasted text') || /untrusted data/i.test(words)) return null;
  return words;
}

export interface TriggerLine {
  /** The line, trimmed and cut to MAX_CANDIDATE_CHARS. */
  text: string;
  /** The text the trigger matched. */
  trigger: string;
}

/** The lines of the user's words that match a trigger, in order. */
export function triggerLines(words: string, triggers: RegExp[]): TriggerLine[] {
  const found: TriggerLine[] = [];
  for (const raw of words.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '') continue;
    for (const pattern of triggers) {
      const match = pattern.exec(line);
      if (match) {
        found.push({ text: line.slice(0, MAX_CANDIDATE_CHARS), trigger: match[0] });
        break;
      }
    }
  }
  return found;
}
