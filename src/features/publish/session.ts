import { readFileSync } from 'fs';
import type { SessionTarget } from '../session-artifacts.js';
import type { PublishMessage, PublishSession } from './render-html.js';

/** The message of a record in the Claude transcript shape: `{role, content}` or `{message: {role, content}}`. */
function messageOf(record: unknown): PublishMessage | undefined {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return undefined;
  const outer = record as Record<string, unknown>;
  const inner = (outer.message && typeof outer.message === 'object' ? outer.message : outer) as Record<string, unknown>;
  if (typeof inner.role !== 'string') return undefined;
  if (typeof inner.content === 'string') return { role: inner.role, text: inner.content };
  if (!Array.isArray(inner.content)) return undefined;
  const parts = inner.content.flatMap((part: unknown) => {
    if (!part || typeof part !== 'object') return [];
    const block = part as Record<string, unknown>;
    return block.type === 'text' && typeof block.text === 'string' ? [block.text] : [];
  });
  return { role: inner.role, text: parts.join('\n') };
}

function parseRecords(target: SessionTarget): unknown[] {
  const text = readFileSync(target.filePath, 'utf8');
  if (target.filePath.endsWith('.jsonl')) {
    return text.split('\n').flatMap((line) => {
      if (!line.trim()) return [];
      try {
        return [JSON.parse(line) as unknown];
      } catch {
        return []; // a torn line from an interrupted write is not a message
      }
    });
  }
  const parsed = JSON.parse(text) as unknown;
  if (Array.isArray(parsed)) return parsed;
  const messages = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).messages : undefined;
  return Array.isArray(messages) ? messages : [];
}

/** The messages of one session file from `listSessionArtifacts`, in file order. */
export function readSessionFile(target: SessionTarget): PublishSession {
  const id = target.fileSessionId ?? '';
  const messages = parseRecords(target).flatMap((record) => {
    const message = messageOf(record);
    return message === undefined ? [] : [message];
  });
  return { id, title: `Session ${id}`, messages };
}
