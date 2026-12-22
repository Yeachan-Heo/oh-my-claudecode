/**
 * Reads the Claude Code transcripts of a project through the session history targets, for the tuners.
 */

import { readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { buildCurrentProjectTargets } from '../session-history-search/index.js';
import { isSessionTranscript } from '../session-history-search/transcript.js';

export interface TranscriptFile {
  sessionId: string;
  filePath: string;
}

export interface TranscriptMessage {
  sessionId: string;
  role: 'user' | 'assistant';
  text: string;
  /** Epoch ms of the record, NaN when the record has no valid timestamp. */
  ts: number;
}

// The transcript file of each session of the project (<session>.jsonl).
export function projectTranscriptFiles(projectRoot: string): TranscriptFile[] {
  return buildCurrentProjectTargets(projectRoot)
    .filter((target) => target.sourceType === 'project-transcript' && isSessionTranscript(target.filePath))
    .map((target) => ({ sessionId: basename(target.filePath, '.jsonl'), filePath: target.filePath }));
}

// The last write time of a transcript file in epoch ms; 0 when the file cannot be read.
export function mtimeOf(filePath: string): number {
  try {
    return statSync(filePath).mtimeMs;
  } catch {
    return 0;
  }
}

// Blocks the host writes into user records. They are not words the user typed. A block runs to its closing tag, or to the end
// of the text when it is cut short.
const HOST_BLOCK = /<(task-notification|teammate-message|agent-message|system-reminder|local-command-stdout|local-command-stderr|local-command-caveat|bash-stdout|bash-stderr)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/g;

// What the user typed in a user record: host blocks and interrupt notices are cut out, the arguments of a command stay.
function stripHostText(text: string): string {
  return text
    .replace(HOST_BLOCK, '')
    .replace(/\[Request interrupted by user[^\]\n]*\]/g, '')
    .replace(/\[SYSTEM NOTIFICATION[\s\S]*$/, '')
    .replace(/<\/?command-args>/g, '')
    .trim();
}

// The text messages of a transcript: user and assistant text blocks. Tool results, sidechain, meta and compact-summary records and records without text are left out.
export function readMessages({ sessionId, filePath }: TranscriptFile): TranscriptMessage[] {
  let content: string;
  try {
    content = readFileSync(filePath, 'utf8');
  } catch {
    return [];
  }
  const messages: TranscriptMessage[] = [];
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    let record: { type?: unknown; timestamp?: unknown; isSidechain?: unknown; isMeta?: unknown; isCompactSummary?: unknown; message?: { content?: unknown } };
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    // Subagent records and records the host injects (skill text, compact summaries) are not what the user typed.
    if (record.isSidechain === true || record.isMeta === true || record.isCompactSummary === true) continue;
    if (record.type !== 'user' && record.type !== 'assistant') continue;
    const blocks = record.message?.content;
    const parts = typeof blocks === 'string'
      ? [blocks]
      : Array.isArray(blocks)
        ? blocks.flatMap((block: { type?: unknown; text?: unknown }) => (block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []))
        : [];
    const joined = parts.join('\n');
    const text = (record.type === 'user' ? stripHostText(joined) : joined).trim();
    if (!text) continue;
    const ts = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : NaN;
    messages.push({ sessionId, role: record.type === 'user' ? 'user' : 'assistant', text, ts });
  }
  return messages;
}
