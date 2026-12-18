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

/** The draft text: the last DRAFT_MAX_LINES tool lines, each cut to DRAFT_LINE_MAX_CHARS. */
export function formatProgressDraft(rows: readonly ProgressRow[]): string {
  return progressLines(rows)
    .slice(-DRAFT_MAX_LINES)
    .map((line) => shortenMiddle(line))
    .join('\n');
}
