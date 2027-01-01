/**
 * Scores the decisions a model saved for the invented conversations in tests/fixtures/memory-save-eval.
 *
 * Run by hand: `npx tsx tests/memory-eval/save-run.ts saves.json`, where saves.json is an array of records
 * `{ "decision": ..., "replaces": ... }` (`replaces` optional). The file prints the score as JSON. Nothing here calls a
 * model or the network, and CI does not run this file.
 *
 * Protocol for preparing saves.json, so that two people who label the same run get the same numbers:
 * 1. The model gets one conversation at a time: its project and its messages, in order. It gets no `kind`, no
 *    `expected` and no conversation `id`. Its saves are labelled per conversation, in fixture order, and within a
 *    conversation in the order the model made them.
 * 2. A save of a decision that the same conversation expects gets that expected `decision` id, whatever its language
 *    and wording. Saves of one expected decision all keep that id; one save with the expected `replaces` counts as
 *    saved, and every other save of that id counts as wrong.
 * 3. A save that is no expected decision of its conversation (a rejected or undecided idea, or a decision of another
 *    conversation) gets the id `off-list/<conversation id>/<n>`, where n counts that conversation's off-list saves
 *    from 1. The id is in no `expected` list, so the save is wrong.
 * 4. `replaces` is written only when the model's save names an older decision it replaces. The name is mapped to the
 *    expected `replaces` id when it names the same older decision; otherwise the model's own name is kept. A
 *    `replaces` is never added where the model wrote none, so a save that leaves it out is wrong for a change.
 * 5. Write saves.json from these labels only; do not edit it by hand afterwards.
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
