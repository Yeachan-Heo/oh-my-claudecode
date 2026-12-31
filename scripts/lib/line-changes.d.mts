export interface LineHunk {
  prev: string | null;
  removed: string[];
  added: string[];
  next: string | null;
}

export interface MaskedText {
  text: string;
  line: string | null;
}

export type UndoResult = { ok: true; text: string } | { ok: false };

export function maskModified(text: string): MaskedText;
export function unmaskModified(text: string, line: string | null): string;
export function lineHunks(before: string, after: string): LineHunk[];
export function changedLines(before: string, after: string): { removed: string[]; added: string[] };
export function undoHunks(current: string, hunks: LineHunk[], options?: { appendAtEnd?: boolean }): UndoResult;
