/** Types of edit-apply.mjs: the edit formats of the edit_file tool. */

/** A refused edit. `code` is one of the error kinds of the edit tool (edit.md:201). */
export class EditError extends Error {
  readonly code: string;
  constructor(code: string, message: string);
}

/**
 * One operation on the original lines: a range (0-based, half-open), an insert at a gap, or a block (PUT N*, CUT N*) that
 * the caller resolves to a range before applyOps.
 */
export type Op =
  | { type: 'range'; a: number; b: number; body: string[] }
  | { type: 'insert'; gap: number | 'end'; body: string[] }
  | { type: 'block'; line: number; cut: boolean; body: string[] };

export type InputSection =
  | { format: 'hashline'; path: string; tag: string; body: string[] }
  | { format: 'find'; body: string[] };

export interface HashlineSection {
  ops: Op[];
  rem: boolean;
  mv: string | null;
}

export interface FindEdit {
  action: 'rep' | 'repn' | 'before' | 'after';
  find: string[];
  body: string[];
}

export interface FindSection {
  path: string;
  edits: FindEdit[];
}

export function snapshotTag(text: string): string;
export function splitLines(text: string): { lines: string[]; trailingNewline: boolean };
export function joinLines(lines: string[], trailingNewline: boolean): string;
export function moveDestination(rest: string): string;
export function parseInput(text: string): InputSection[];
export function parseHashline(body: string[]): HashlineSection;
export function parseFind(body: string[]): FindSection;
export function compileFind(lines: string[], parsed: FindSection): Op[];
export function applyOps(lines: string[], ops: Op[]): string[];
