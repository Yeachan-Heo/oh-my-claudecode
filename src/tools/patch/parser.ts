/**
 * Parser for the apply_patch grammar. The grammar follows the ApplyPatch description of letta-code
 * (src/tools/descriptions/ApplyPatch.md, Apache-2.0) and the apply_patch prompt of oh-my-pi
 * (crates/edit/prompts/apply_patch.md, MIT). It only reads the syntax; hunks are matched against files in apply.ts.
 */

const BEGIN = '*** Begin Patch';
const END = '*** End Patch';
const MOVE_TO = '*** Move to:';
const END_OF_FILE = '*** End of File';

/** Most file operations one patch may hold. */
export const MAX_PATCH_OPERATIONS = 64;

/** Largest patch text, in UTF-8 bytes. */
export const MAX_PATCH_BYTES = 1024 * 1024;

/** A patch that cannot be read or applied. The message says what is wrong and, for syntax, on which line. */
export class PatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PatchError';
  }
}

/** One line of a hunk: `context` is in the file and in the new text, `remove` only in the file, `add` only in the new text. */
export interface HunkLine {
  kind: 'context' | 'remove' | 'add';
  text: string;
}

export interface PatchHunk {
  /** Text after `@@`; absent for a hunk without a header. */
  header?: string;
  /** The lines of the hunk in patch order. */
  lines: HunkLine[];
  /** The hunk ends at the end of the file. */
  eof: boolean;
  /** Line of the patch that starts the hunk, 1-based. */
  line: number;
}

export type PatchOperation =
  | { kind: 'add'; path: string; lines: string[] }
  | { kind: 'delete'; path: string }
  | { kind: 'update'; path: string; moveTo?: string; hunks: PatchHunk[] };

/** Parses a whole patch. Throws PatchError on a syntax error, on too many operations, or on a patch over 1 MiB. */
export function parsePatch(input: string): PatchOperation[] {
  if (Buffer.byteLength(input, 'utf8') > MAX_PATCH_BYTES) {
    throw new PatchError(`Patch is larger than 1 MiB`);
  }
  const lines = input.replace(/\r\n/g, '\n').split('\n');
  let i = 0;
  while (i < lines.length && lines[i].trim() === '') i++;
  if (lines[i] !== BEGIN) throw syntaxError(i + 1, `expected "${BEGIN}"`);
  i++;

  const ops: PatchOperation[] = [];
  for (;;) {
    if (i >= lines.length) throw new PatchError(`Patch syntax error: missing "${END}"`);
    const line = lines[i];
    const lineNo = i + 1;
    if (line === END) {
      i++;
      break;
    }
    if (line === '') {
      i++;
    } else if (line.startsWith('*** Add File:')) {
      const path = headerPath(line, lineNo);
      i++;
      const content: string[] = [];
      while (i < lines.length && lines[i].startsWith('+')) {
        content.push(lines[i].slice(1));
        i++;
      }
      ops.push({ kind: 'add', path, lines: content });
    } else if (line.startsWith('*** Delete File:')) {
      ops.push({ kind: 'delete', path: headerPath(line, lineNo) });
      i++;
    } else if (line.startsWith('*** Update File:')) {
      const path = headerPath(line, lineNo);
      i++;
      let moveTo: string | undefined;
      if (i < lines.length && lines[i].startsWith(MOVE_TO)) {
        moveTo = headerPath(lines[i], i + 1);
        i++;
      }
      const parsed = parseHunks(lines, i);
      i = parsed.next;
      if (parsed.hunks.length === 0 && moveTo === undefined) {
        throw syntaxError(lineNo, `Update File "${path}" has no hunks and no Move to`);
      }
      ops.push({ kind: 'update', path, ...(moveTo !== undefined ? { moveTo } : {}), hunks: parsed.hunks });
    } else {
      throw syntaxError(lineNo, `unexpected line; expected a file header or "${END}"`);
    }
  }

  for (let rest = i; rest < lines.length; rest++) {
    if (lines[rest].trim() !== '') throw syntaxError(rest + 1, `text after "${END}"`);
  }
  if (ops.length > MAX_PATCH_OPERATIONS) {
    throw new PatchError(`Patch has ${ops.length} operations; the limit is ${MAX_PATCH_OPERATIONS}`);
  }
  return ops;
}

function syntaxError(line: number, reason: string): PatchError {
  return new PatchError(`Patch syntax error at line ${line}: ${reason}`);
}

function headerPath(line: string, lineNo: number): string {
  const path = line.slice(line.indexOf(':') + 1).trim();
  if (path === '') throw syntaxError(lineNo, 'missing path');
  return path;
}

/** A line that starts the next file operation or ends the patch. */
function isBoundary(line: string): boolean {
  return (
    line === END ||
    line.startsWith('*** Add File:') ||
    line.startsWith('*** Delete File:') ||
    line.startsWith('*** Update File:')
  );
}

/**
 * Reads the hunks of one Update File, from `start` up to the next file header or End Patch. Blank lines directly
 * before a boundary are not context. A hunk without `@@` is allowed only as the first hunk.
 */
function parseHunks(lines: string[], start: number): { hunks: PatchHunk[]; next: number } {
  const hunks: PatchHunk[] = [];
  let hunk: PatchHunk | null = null;
  let i = start;
  while (i < lines.length && !isBoundary(lines[i])) {
    const text = lines[i];
    const lineNo = i + 1;
    if (text === '') {
      // The whole run of blank lines is read once: it ends at a boundary (not context), is skipped after End of File, or is
      // context of the current hunk. Scanning it again for every blank line would make a long run quadratic.
      let j = i;
      while (j < lines.length && lines[j] === '') j++;
      if (j >= lines.length || isBoundary(lines[j])) {
        i = j;
        break;
      }
      if (hunk !== null && hunk.eof) {
        i = j;
        continue;
      }
      for (; i < j; i++) {
        if (hunk === null) {
          hunk = newHunk(i + 1, undefined);
          hunks.push(hunk);
        }
        addHunkLine(hunk, '', i + 1);
      }
      continue;
    }
    if (text.startsWith('@@')) {
      hunk = newHunk(lineNo, text.slice(2).trim() || undefined);
      hunks.push(hunk);
    } else if (text === END_OF_FILE) {
      if (hunk === null) throw syntaxError(lineNo, `"${END_OF_FILE}" before any hunk`);
      hunk.eof = true;
    } else {
      if (hunk === null) {
        hunk = newHunk(lineNo, undefined);
        hunks.push(hunk);
      } else if (hunk.eof) {
        throw syntaxError(lineNo, `hunk line after "${END_OF_FILE}"; start the next hunk with @@`);
      }
      addHunkLine(hunk, text, lineNo);
    }
    i++;
  }
  for (const h of hunks) {
    if (h.lines.length === 0) throw syntaxError(h.line, 'hunk has no lines');
  }
  return { hunks, next: i };
}

function newHunk(line: number, header?: string): PatchHunk {
  return { ...(header !== undefined ? { header } : {}), lines: [], eof: false, line };
}

function addHunkLine(hunk: PatchHunk, text: string, lineNo: number): void {
  if (text === '') {
    hunk.lines.push({ kind: 'context', text: '' });
    return;
  }
  const marker = text.charAt(0);
  if (marker === ' ') {
    hunk.lines.push({ kind: 'context', text: text.slice(1) });
  } else if (marker === '-') {
    hunk.lines.push({ kind: 'remove', text: text.slice(1) });
  } else if (marker === '+') {
    hunk.lines.push({ kind: 'add', text: text.slice(1) });
  } else {
    throw syntaxError(lineNo, 'expected a hunk line that starts with space, "-" or "+", or a "@@" header');
  }
}
