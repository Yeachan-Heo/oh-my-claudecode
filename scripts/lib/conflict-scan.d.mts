// Types of scripts/lib/conflict-scan.mjs: one git merge-conflict block, and the scanner that returns them.

/** A completed conflict block. Line numbers are 1-based file lines; the sides hold the lines between the markers. */
export interface ConflictBlock {
  /** Line of the opening marker. */
  startLine: number;
  /** Line of the separator. */
  separatorLine: number;
  /** Line of the closing marker. */
  endLine: number;
  /** Line of the base marker; present only in a diff3 block. */
  baseLine?: number;
  oursLabel?: string;
  baseLabel?: string;
  theirsLabel?: string;
  oursLines: string[];
  /** The base section; present only in a diff3 block. */
  baseLines?: string[];
  theirsLines: string[];
}

/** Completed conflict blocks in `lines`, in file order. `firstLineNumber` is the file line of `lines[0]`. */
export function scanConflictLines(lines: readonly string[], firstLineNumber: number): ConflictBlock[];
