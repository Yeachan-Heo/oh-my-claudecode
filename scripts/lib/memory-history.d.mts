// Types of lib/memory-history.mjs for the TypeScript tests. Only the exports they use are declared.

type Env = Record<string, string | undefined>;

/** The events a row can carry. `cli` is only written on the uncertain row of an undo or relocate. */
export type MemoryEvent = 'tool' | 'prompt' | 'start' | 'cli' | 'undo' | 'relocate';

/**
 * One block of changed lines of a file: `at` is the index in the text after the change where `added` starts (for an
 * empty `added`, where `removed` stood). `prev` and `next` are the neighbouring lines, null at the edge of the file.
 */
export interface MemoryLineHunk {
  at: number;
  prev: string | null;
  removed: string[];
  added: string[];
  next: string | null;
}

export type MemoryFileChange =
  | { name: string; kind: 'edit'; hunks: MemoryLineHunk[] }
  | { name: string; kind: 'create'; text: string }
  | { name: string; kind: 'delete'; text: string };

export interface MemoryChangeRow {
  id: string;
  at: string;
  session: string;
  certain: boolean;
  event: MemoryEvent;
  undoes?: string;
  files: MemoryFileChange[];
}

/** The text of a file right before and right after the author's write; null for a file that did not exist. */
export interface MemoryWrittenPair {
  before: string | null;
  after: string | null;
}

export interface MemoryRecordInput {
  memoryDir: string;
  sessionId: string;
  event: MemoryEvent;
  /**
   * File name to the author's write. A pair gives a certain row; a string or null (the text before, text after unknown)
   * makes the whole change of that file uncertain.
   */
  own?: Record<string, MemoryWrittenPair | string | null>;
  undoes?: string;
  /** Epoch milliseconds; defaults to Date.now(). */
  now?: number;
}

/** The largest memory file, in bytes, whose changes are recorded. */
export const MAX_FILE_BYTES: number;

/** True only when OMC_MEMORY_HISTORY is exactly '1'. */
export function memoryHistoryOn(env?: Env): boolean;

/** The history directory of a memory directory, under the global OMC state. */
export function historyDirOf(memoryDir: string): string;

/**
 * The valid rows of the history of `memoryDir` at most 90 days old at `now` (default: the current time), oldest first;
 * lines that are not rows are skipped.
 */
export function readChanges(memoryDir: string, now?: number): MemoryChangeRow[];

/** Removes the rows more than 90 days old at `now` from the history on disk, under the index lock. */
export function pruneChanges(memoryDir: string, now?: number): void;

/**
 * Merges the rows of the history of `oldMemoryDir` into the history of `newMemoryDir`: a row whose id is already there is
 * skipped, the rest are sorted by `at` and held to the same limits. The old history is left as it is. Throws when the new
 * history is busy.
 */
export function mergeHistory(oldMemoryDir: string, newMemoryDir: string): void;

/**
 * The text a Write or Edit leaves in its file, given the tool input and the text before the write; undefined when it
 * cannot be known.
 */
export function textAfterWrite(toolName: string, toolInput: unknown, before: string | null | undefined): string | undefined;

/** Records the changes made to `memoryDir` since the last record. Never throws on a corrupt history file. */
export function recordMemoryChanges(input: MemoryRecordInput): void;

/** The part of recordMemoryChanges that runs under the index lock. */
export function applyMemoryChanges(input: MemoryRecordInput): void;
