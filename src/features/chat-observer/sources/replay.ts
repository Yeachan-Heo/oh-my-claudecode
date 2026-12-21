import { readFileSync } from 'node:fs';
import type { ChatEvent, ChatEventKind } from '../types.js';

const KINDS: readonly ChatEventKind[] = ['message', 'edit', 'unsend', 'reaction', 'unreaction'];

function text(record: Record<string, unknown>, key: string, line: number): string {
  const value = record[key];
  if (typeof value !== 'string') throw new Error(`replay line ${line}: "${key}" must be a string`);
  return value;
}

/** One JSON object per line, with the fields of ChatEvent and `ts` as an ISO time. */
export function parseReplayLine(raw: string, line: number): ChatEvent {
  const record = JSON.parse(raw) as Record<string, unknown>;
  const kind = text(record, 'kind', line);
  if (!KINDS.includes(kind as ChatEventKind)) throw new Error(`replay line ${line}: unknown kind "${kind}"`);
  const ts = Date.parse(text(record, 'ts', line));
  if (Number.isNaN(ts)) throw new Error(`replay line ${line}: "ts" is not a time`);
  const direct = record.direct;
  if (typeof direct !== 'boolean') throw new Error(`replay line ${line}: "direct" must be true or false`);
  const event: ChatEvent = {
    id: text(record, 'id', line),
    chatId: text(record, 'chatId', line),
    chatName: text(record, 'chatName', line),
    author: text(record, 'author', line),
    ts,
    text: text(record, 'text', line),
    kind: kind as ChatEventKind,
    direct,
  };
  if (typeof record.thread === 'string') event.thread = record.thread;
  if (typeof record.targetId === 'string') event.targetId = record.targetId;
  return event;
}

/** Reads a replay file of chat events in file order. */
export function readReplayFile(file: string): ChatEvent[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .map((line, index) => ({ line: line.trim(), number: index + 1 }))
    .filter(entry => entry.line.length > 0)
    .map(entry => parseReplayLine(entry.line, entry.number));
}
