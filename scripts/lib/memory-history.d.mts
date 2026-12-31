// Types of lib/memory-history.mjs for the TypeScript tests. Only the exports they use are declared.

type Env = Record<string, string | undefined>;

/** The events a row can carry. `cli` is only written on the uncertain row of an undo or relocate. */
export type MemoryEvent = 'tool' | 'prompt' | 'start' | 'cli' | 'undo' | 'relocate';

/** One block of changed lines of a file: `prev` and `next` are the neighbouring lines, null at the edge of the file. */
export interface MemoryLineHunk {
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

export interface MemoryRecordInput {
  memoryDir: string;
  sessionId: string;
  event: MemoryEvent;
  /** File name to its text right before the author's write, null when the file did not exist. */
  own?: Record<string, string | null>;
  undoes?: string;
  /** Epoch milliseconds; defaults to Date.now(). */
  now?: number;
}

/** True only when OMC_MEMORY_HISTORY is exactly '1'. */
export function memoryHistoryOn(env?: Env): boolean;

/** The history directory of a memory directory, under the global OMC state. */
export function historyDirOf(memoryDir: string): string;

/** The valid rows of the history of `memoryDir`, oldest first; lines that are not rows are skipped. */
export function readChanges(memoryDir: string): MemoryChangeRow[];

/** Records the changes made to `memoryDir` since the last record. Never throws on a corrupt history file. */
export function recordMemoryChanges(input: MemoryRecordInput): void;

/** The part of recordMemoryChanges that runs under the index lock. */
export function applyMemoryChanges(input: MemoryRecordInput): void;
