/**
 * Unified diff of one file change. The changed region is the text between the common prefix and the common suffix
 * of the two versions, which is one hunk: a single-value edit changes one contiguous region. Context is `context` lines.
 * A line without its newline (the last line of a file that does not end in one) is followed by the marker line that
 * `git apply` expects; an empty side of the hunk is written as `-0,0` or `+0,0`. A nonempty diff ends with a newline.
 */

interface Line {
  readonly text: string;
  readonly eol: boolean;
}

const NO_NEWLINE_MARKER = "\\ No newline at end of file";

/** The lines of a text: a final newline ends the last line and does not start another one. */
function splitLines(value: string): Line[] {
  const parts = value.split("\n");
  const last = parts.pop() ?? "";
  const lines: Line[] = parts.map((text) => ({ text, eol: true }));
  if (last !== "") {
    lines.push({ text: last, eol: false });
  }
  return lines;
}

function sameLineAt(a: readonly Line[], i: number, b: readonly Line[], j: number): boolean {
  const x = a[i];
  const y = b[j];
  return x !== undefined && y !== undefined && x.text === y.text && x.eol === y.eol;
}

function render(prefix: string, line: Line): string[] {
  return line.eol ? [`${prefix}${line.text}`] : [`${prefix}${line.text}`, NO_NEWLINE_MARKER];
}

export function unifiedDiff(file: string, before: string, after: string, context = 3): string {
  if (before === after) {
    return "";
  }
  const a = splitLines(before);
  const b = splitLines(after);
  let start = 0;
  while (start < a.length && start < b.length && sameLineAt(a, start, b, start)) {
    start += 1;
  }
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && sameLineAt(a, endA - 1, b, endB - 1)) {
    endA -= 1;
    endB -= 1;
  }
  const ctxStart = Math.max(0, start - context);
  const ctxEndA = Math.min(a.length, endA + context);
  const ctxEndB = Math.min(b.length, endB + context);

  const body: string[] = [];
  for (const line of a.slice(ctxStart, start)) body.push(...render(" ", line));
  for (const line of a.slice(start, endA)) body.push(...render("-", line));
  for (const line of b.slice(start, endB)) body.push(...render("+", line));
  for (const line of a.slice(endA, ctxEndA)) body.push(...render(" ", line));

  const oldCount = ctxEndA - ctxStart;
  const newCount = ctxEndB - ctxStart;
  // A range with no lines is written as the line before it (0 for the start of the file), as diff does.
  const oldStart = oldCount === 0 ? ctxStart : ctxStart + 1;
  const newStart = newCount === 0 ? ctxStart : ctxStart + 1;
  return [
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
    ...body,
  ].join("\n") + "\n";
}
