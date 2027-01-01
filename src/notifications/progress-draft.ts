/**
 * Progress draft text for a channel stream turn. Pure: the rows are the
 * progress.jsonl rows that scripts/lib/progress-draft.mjs writes, and the reply
 * daemon sends the text. A draft shows the last few tool calls of the turn.
 */

/** One progress.jsonl row as the daemon reads it. Fields a kind does not use are absent. */
export interface ProgressRow {
  kind: string;
  ts?: string;
  tool?: string;
  arg?: string;
  text?: string;
  error?: string;
  /** The sentence that says why the turn failed; an error row only. */
  failure?: string;
  /** True when the error row is decided elsewhere (a pool worker), so the turn gets no failure sentence. */
  deferred?: boolean;
  /** The hook cut a field to fit its row; a cut end text is replaced by the transcript's text. */
  cut?: boolean;
}

/** The draft shows at most this many lines, the most recent ones. */
export const DRAFT_MAX_LINES = 8;

/** A draft line is cut to this many characters. */
export const DRAFT_LINE_MAX_CHARS = 120;

/** Characters kept at the start of a cut line; the rest of the room keeps the end. */
const HEAD_CHARS = 40;

/** One line per tool row: "<tool> <argument>". Other kinds draw no line. */
export function progressLines(rows: readonly ProgressRow[]): string[] {
  return rows
    .filter((row) => row.kind === 'tool')
    .map((row) => {
      const tool = row.tool ?? 'tool';
      return row.arg ? `${tool} ${row.arg}` : tool;
    });
}

/**
 * Cuts a line to `max` characters by removing its middle. The end of a long
 * path names the file, so the end stays and the start keeps a short head.
 */
export function shortenMiddle(line: string, max: number = DRAFT_LINE_MAX_CHARS): string {
  const chars = Array.from(line);
  if (chars.length <= max) return line;
  const tailLength = max - HEAD_CHARS - 1;
  return `${chars.slice(0, HEAD_CHARS).join('')}…${chars.slice(chars.length - tailLength).join('')}`;
}

const FENCE_LINE = /^\s*```(.*)$/;

/** Room kept at the end of a chunk for a closing fence line, "\n```". */
const CLOSER_RESERVE = 4;

/** Runs of consecutive table lines (lines that begin with "|"), as [start, end) character offsets. */
function tableRuns(text: string): Array<[number, number]> {
  const runs: Array<[number, number]> = [];
  let position = 0;
  let runStart = -1;
  for (const line of text.split('\n')) {
    const isTable = line.trimStart().startsWith('|');
    if (isTable && runStart === -1) runStart = position;
    if (!isTable && runStart !== -1) {
      runs.push([runStart, position - 1]);
      runStart = -1;
    }
    position += line.length + 1;
  }
  if (runStart !== -1) runs.push([runStart, text.length]);
  return runs;
}

/**
 * Where to cut `text` so that the first part fits `budget` characters. The cut prefers a blank line,
 * then a line end, then a sentence end. A table is never cut: the cut moves to its start, or past it
 * when it starts the text and fits.
 */
function findCut(text: string, budget: number): number {
  const window = text.slice(0, budget);
  const floor = Math.floor(budget / 2);
  let cut = window.lastIndexOf('\n\n');
  if (cut < floor) cut = window.lastIndexOf('\n');
  if (cut < floor) {
    const sentence = window.lastIndexOf('. ');
    cut = sentence < 0 ? -1 : sentence + 1;
  }
  if (cut < floor) cut = budget;
  for (const [start, end] of tableRuns(text)) {
    if (start < cut && cut < end) {
      if (start > 0) return start;
      if (end <= budget) return end;
      break;
    }
  }
  // Do not split a surrogate pair at a hard cut.
  const code = text.charCodeAt(cut - 1);
  if (cut === budget && code >= 0xd800 && code <= 0xdbff) cut -= 1;
  return Math.max(1, cut);
}

/** The info string of the fence left open after `text`, given the fence open before it; null when none is open. */
function fenceAfter(open: string | null, text: string): string | null {
  let state = open;
  for (const line of text.split('\n')) {
    const match = FENCE_LINE.exec(line);
    if (match) state = state === null ? match[1].trim() : null;
  }
  return state;
}

/**
 * Splits a text block into chunks of at most `limit` characters, for a chat message each. A fenced code
 * block that is cut is closed at the end of its chunk and opened again at the start of the next. A table
 * is kept whole when it fits. A block that fits is one chunk.
 */
export function chunkBlock(text: string, limit: number): string[] {
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let rest = text;
  let fence: string | null = null; // the info string of the fence open at the start of `rest`
  while (rest.length > 0) {
    const prefix = fence === null ? '' : `\`\`\`${fence}\n`;
    if (prefix.length + rest.length <= limit) {
      chunks.push(prefix + rest);
      break;
    }
    const cut = findCut(rest, limit - prefix.length - CLOSER_RESERVE);
    const piece = rest.slice(0, cut).replace(/\n+$/, '');
    const open = fenceAfter(fence, piece);
    chunks.push(open === null ? prefix + piece : `${prefix}${piece}\n\`\`\``);
    fence = open;
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  return chunks;
}

/** The draft text: the last DRAFT_MAX_LINES tool lines, each cut to DRAFT_LINE_MAX_CHARS. */
export function formatProgressDraft(rows: readonly ProgressRow[]): string {
  return progressLines(rows)
    .slice(-DRAFT_MAX_LINES)
    .map((line) => shortenMiddle(line))
    .join('\n');
}
