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
/** Prose files: their `#` lines are headings and their `//` lines are text, so they hold no code comment. */
const PROSE_FILE = /\.(md|mdx|markdown|txt|rst|adoc)$/i;

/** The index of the comment marker that starts a comment on the line, or -1: a marker inside a quoted string does not count. */
function markerStart(line: string): number {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote !== null) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    else if (ch === '#' || (ch === '/' && line[i + 1] === '/') || (ch === '-' && line[i + 1] === '-')) return i;
  }
  return -1;
}

export function detectAiComments(file: string, content: string): AiComment[] {
  if (PROSE_FILE.test(file)) return [];
  const comments: AiComment[] = [];
  const lines = content.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const start = markerStart(lines[index]);
    if (start < 0) continue;
    const text = lines[index].slice(start).replace(/^(#|\/\/|--)/, '').trim();
    const kind = classify(text);
    if (kind === null) continue;
    comments.push({ file, line: index + 1, text, kind });
  }
  return comments;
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
    blocks.push(`${file}:`, ...renderContext(content, comments));
  }
  return [...PROMPT_HEADER, '', ...blocks].join('\n');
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
      rendered.push(`${marked.has(number) ? '█' : '│'}${lines[number - 1]}`);
    }
    next = to + 1;
  }
  if (next <= lines.length) rendered.push('⋮...');
  return rendered;
}
