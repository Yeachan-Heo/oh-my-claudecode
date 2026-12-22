/**
 * AI comment detector.
 *
 * Rule adapted from aider (Apache-2.0): a one-line `#`, `//` or `--` comment
 * whose text starts or ends with the word `AI`, with an optional `!` or `?`
 * right after it. Upper case only; `;` is not a comment marker here.
 * Source: aider/aider/watch.py (FileWatcher.ai_comment_pattern) and
 * aider/website/docs/usage/watch.md.
 */

export type AiCommentKind = 'note' | 'action' | 'question';

export interface AiComment {
  file: string;
  line: number;
  text: string;
  kind: AiCommentKind;
}

export interface AiCommentFile {
  file: string;
  content: string;
  comments: readonly AiComment[];
}

const LEADING_AI = /^AI([!?])?(?!\w)/;
const TRAILING_AI = /(?<!\w)AI([!?])?$/;
const CONTEXT_LINES = 3;
/** A longer line is shown as its first and last characters, so a comment at the end of a minified line stays in the prompt. */
const MAX_LINE_CHARS = 400;
/** Prose files: their `#` lines are headings and their `//` lines are text, so they hold no code comment. */
const PROSE_FILE = /\.(md|mdx|markdown|txt|rst|adoc)$/i;

function isMarkerAt(line: string, i: number): boolean {
  const ch = line[i];
  return ch === '#' || (ch === '/' && line[i + 1] === '/') || (ch === '-' && line[i + 1] === '-');
}

type MultilineQuote = { quote: string; triple: boolean };

/**
 * The index of each comment marker on the line that is outside a quoted string, in order. The state of a string that
 * spans lines (a JavaScript template literal or a Python triple-quoted string) carries into the next line. A single-
 * or double-quoted string still open at the end of the line never closes there (the apostrophe of a lifetime, `'a`,
 * opens one), so the markers after it count too.
 * A comment marker ends the line's string state: the text after it is comment, so a backtick or triple quote in that
 * comment opens nothing for the lines below.
 */
function markerStarts(line: string, state: MultilineQuote | null): { starts: number[]; state: MultilineQuote | null } {
  const starts: number[] = [];
  let i = 0;
  const carry = (open: MultilineQuote): MultilineQuote | null => (starts.length === 0 ? open : null);
  // Scans a quoted string from the current index; true when it closes on this line.
  const consumeQuoted = (quote: string, triple: boolean): boolean => {
    const delimiter = triple ? quote.repeat(3) : quote;
    while (i < line.length) {
      if (line[i] === '\\') {
        i += 2;
        continue;
      }
      if (triple) {
        if (line.startsWith(delimiter, i)) {
          i += delimiter.length;
          return true;
        }
      } else if (line[i] === quote) {
        i += 1;
        return true;
      }
      i += 1;
    }
    return false;
  };
  if (state !== null) {
    if (!consumeQuoted(state.quote, state.triple)) return { starts, state };
    state = null;
  }
  while (i < line.length) {
    const ch = line[i];
    if (ch === '`') {
      i += 1;
      if (!consumeQuoted(ch, false)) return { starts, state: carry({ quote: ch, triple: false }) };
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (line.startsWith(ch.repeat(3), i)) {
        i += 3;
        if (!consumeQuoted(ch, true)) return { starts, state: carry({ quote: ch, triple: true }) };
        continue;
      }
      const openedAt = i;
      i += 1;
      if (consumeQuoted(ch, false)) continue;
      // A single quote that opens and never closes on the line is a lifetime or an apostrophe: the markers after it count.
      i = openedAt + 1;
      continue;
    }
    if (isMarkerAt(line, i)) starts.push(i);
    i += 1;
  }
  return { starts, state: null };
}

export function detectAiComments(file: string, content: string): AiComment[] {
  if (PROSE_FILE.test(file)) return [];
  const lines = content.split(/\r?\n/);
  let found: AiComment[] = [];
  let start = 0;
  for (;;) {
    const scan = scanComments(file, lines, start);
    const openedAt = scan.openedAt;
    if (openedAt === null) return [...found, ...scan.comments];
    // A quote still open at the end of the file was no string (a regex literal, or a backtick in a block comment). The lines after the
    // line that opened it are scanned again without it; the comments before that line stay.
    found = [...found, ...scan.comments.filter((comment) => comment.line - 1 <= openedAt)];
    start = openedAt + 1;
  }
}

/** The comments of the lines from `start` on, and the line where the quote still open at the end began (null when none is open). */
function scanComments(file: string, lines: readonly string[], start: number): { comments: AiComment[]; openedAt: number | null } {
  const comments: AiComment[] = [];
  let state: MultilineQuote | null = null;
  let stateStart = start;
  for (let index = start; index < lines.length; index++) {
    const scanned = markerStarts(lines[index], state);
    // A quote that opens on this line, or a new one that opens after the old one closes here, starts on this line. A quote carried on
    // from before is the same object, so its start stays.
    if (scanned.state !== null && scanned.state !== state) stateStart = index;
    state = scanned.state;
    // The first marker whose text is a comment decides: `--flag`, `n--`, `n // 2` or `#fff` before the real `# AI!` is not one.
    for (const markerStart of scanned.starts) {
      const text = lines[index].slice(markerStart).replace(/^(#|\/\/|--)/, '').trim();
      const kind = classify(text);
      if (kind !== null) {
        comments.push({ file, line: index + 1, text, kind });
        break;
      }
    }
  }
  return { comments, openedAt: state === null ? null : stateStart };
}

function classify(text: string): AiCommentKind | null {
  const trailing = TRAILING_AI.exec(text);
  const leading = LEADING_AI.exec(text);
  if (!trailing && !leading) return null;
  // A trailing mark decides the kind; a leading mark is used when there is none at the end.
  const mark = (trailing ?? leading)![1];
  if (mark === '!') return 'action';
  if (mark === '?') return 'question';
  return 'note';
}

/**
 * Removes control characters (C0 except tab and line feed, DEL and C1) and bidirectional controls: a terminal or a model reads them as
 * formatting, not text.
 */
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export function stripControl(text: string): string {
  return text.replace(CONTROL_CHARACTERS, '');
}

/** A file path as the prompt shows it: no control character, and no tab or line feed, so a path cannot start a line of its own. */
function pathText(file: string): string {
  return stripControl(file).replace(/[\t\n]/g, '');
}

const PROMPT_HEADER = [
  'The lines marked █ are AI comments in the files shared with you.',
  'An "AI!" comment asks for a change, an "AI?" comment asks a question, and other AI comments are notes.',
  'Act on them, then remove these AI comments from the code.',
];

/**
 * Builds the prompt for a batch of AI comments. Each comment is shown with
 * CONTEXT_LINES lines of code on both sides; `⋮...` marks skipped lines.
 */
export function buildAiCommentPrompt(files: readonly AiCommentFile[]): string {
  const blocks: string[] = [];
  for (const { file, content, comments } of files) {
    if (comments.length === 0) continue;
    blocks.push(`${pathText(file)}:`, ...renderContext(content, comments));
  }
  return [...PROMPT_HEADER, '', ...blocks].join('\n');
}

function clipLine(text: string): string {
  if (text.length <= MAX_LINE_CHARS) return text;
  const half = MAX_LINE_CHARS / 2;
  return `${text.slice(0, half)} … ${text.slice(-half)}`;
}

function renderContext(content: string, comments: readonly AiComment[]): string[] {
  const lines = content.split(/\r?\n/);
  const marked = new Set(comments.map((comment) => comment.line));
  const ranges: Array<[number, number]> = [];
  for (const line of [...marked].sort((a, b) => a - b)) {
    const from = Math.max(1, line - CONTEXT_LINES);
    const to = Math.min(lines.length, line + CONTEXT_LINES);
    const last = ranges.at(-1);
    if (last && from <= last[1] + 1) {
      last[1] = Math.max(last[1], to);
    } else {
      ranges.push([from, to]);
    }
  }

  const rendered: string[] = [];
  let next = 1;
  for (const [from, to] of ranges) {
    if (from > next) rendered.push('⋮...');
    for (let number = from; number <= to; number++) {
      rendered.push(`${marked.has(number) ? '█' : '│'}${clipLine(stripControl(lines[number - 1]))}`);
    }
    next = to + 1;
  }
  if (next <= lines.length) rendered.push('⋮...');
  return rendered;
}
