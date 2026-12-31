/** One block of changed lines. `at` is the index in the lines of the text after the change where `added` starts; for an empty
 * `added`, where `removed` stood. `prev` and `next` are the neighbouring lines of that text, null at its edges. */
export interface LineHunk {
  at: number;
  prev: string | null;
  removed: string[];
  added: string[];
  next: string | null;
}

export interface MaskedText {
  text: string;
  line: string | null;
}

/** `chain`: the history does not match the text. `later`: a later change touches the lines of the change. */
export type UndoResult = { ok: true; text: string } | { ok: false; reason: 'chain' | 'later' };

export function maskModified(text: string): MaskedText;
export function unmaskModified(text: string, line: string | null): string;
export function lineHunks(before: string, after: string): LineHunk[];
export function changedLines(before: string, after: string): { removed: string[]; added: string[] };

/**
 * Takes the change `hunks` back on `current`. `later` holds the blocks of each later change of the text, oldest first.
 * With appendAtEnd, a block that only removes lines and that a later change cut through is added at the end of the text instead, all its lines in order, even where the same lines are already there. Other such blocks still give 'later'.
 */
export function undoChange(
  current: string,
  hunks: LineHunk[],
  later?: LineHunk[][],
  options?: { appendAtEnd?: boolean },
): UndoResult;
