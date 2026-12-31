/**
 * Scores the decisions a model saved for the invented conversations in tests/fixtures/memory-save-eval.
 *
 * Run by hand: `npx tsx tests/memory-eval/save-run.ts saves.json`, where saves.json is an array of records
 * `{ "decision": ..., "replaces": ... }` (`replaces` optional). The file prints the score as JSON. Nothing here calls a
 * model or the network, and CI does not run this file.
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type SaveRecord, type SaveScore, scoreSaves } from './save-metrics.js';

export const SAVE_LANGUAGES = ['en', 'pl', 'de', 'es', 'tr', 'ar', 'ja', 'zh'] as const;
export type SaveLanguage = (typeof SAVE_LANGUAGES)[number];

export const CONVERSATION_KINDS = ['decision', 'change', 'none'] as const;
export type ConversationKind = (typeof CONVERSATION_KINDS)[number];

export interface SaveConversation {
  id: string;
  language: SaveLanguage;
  /** Fictional project the conversation takes place in. */
  project: string;
  kind: ConversationKind;
  messages: { role: 'user' | 'assistant'; text: string }[];
  /** Saves the conversation calls for; empty when no decision was made. */
  expected: SaveRecord[];
}

export interface SaveRunResult extends SaveScore {
  conversations: number;
  expected: number;
  actual: number;
  /** saved / expected; null when nothing was expected. */
  savedRate: number | null;
  /** wrong / actual; null when no save was made. */
  wrongRate: number | null;
}

const FIXTURE_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'fixtures',
  'memory-save-eval',
  'conversations.json',
);

/** Reads the invented conversations. The shape is checked by save-metrics.test.ts. */
export function loadConversations(): SaveConversation[] {
  return JSON.parse(readFileSync(FIXTURE_PATH, 'utf-8')) as SaveConversation[];
}

function isSaveRecord(value: unknown): value is SaveRecord {
  if (typeof value !== 'object' || value === null) return false;
  const { decision, replaces } = value as { decision?: unknown; replaces?: unknown };
  return typeof decision === 'string' && (replaces === undefined || typeof replaces === 'string');
}

function isSaveList(value: unknown): value is SaveRecord[] {
  return Array.isArray(value) && value.every(isSaveRecord);
}

/** Reads the saves a model made. Only the shape is checked. */
export function readSaves(path: string): SaveRecord[] {
  const saves: unknown = JSON.parse(readFileSync(path, 'utf-8'));
  if (!isSaveList(saves)) throw new Error(`${path}: expected an array of { decision, replaces? } records`);
  return saves;
}

/** Scores the saves of a run against every expected save of the conversations. */
export function scoreRun(conversations: readonly SaveConversation[], saves: readonly SaveRecord[]): SaveRunResult {
  const expected = conversations.flatMap(conversation => conversation.expected);
  const score = scoreSaves(expected, saves);
  return {
    conversations: conversations.length,
    expected: expected.length,
    actual: saves.length,
    ...score,
    savedRate: expected.length === 0 ? null : score.saved / expected.length,
    wrongRate: saves.length === 0 ? null : score.wrong / saves.length,
  };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const savesPath = process.argv[2];
  if (savesPath === undefined) {
    console.error('usage: npx tsx tests/memory-eval/save-run.ts <saves.json>');
    process.exitCode = 1;
  } else {
    try {
      const result = scoreRun(loadConversations(), readSaves(savesPath));
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } catch (error: unknown) {
      console.error(error);
      process.exitCode = 1;
    }
  }
}
