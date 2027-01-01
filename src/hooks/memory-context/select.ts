/**
 * Picks the lines of one memory block within its character limit. Pure: it reads no store and writes no file.
 *
 * An item is kept whole or left out whole, so no line is cut in the middle. An item that does not fit may keep its `idLine`
 * instead, so a rule stays named. The first item that fits neither way ends the block: it and every later item are left out, so
 * the block never has a gap. Items left out are counted, and the block ends with one line that says how many.
 */

/** One item of a memory block. */
export interface BlockItem {
  /** The line the block shows for the item. It holds no line break. */
  line: string;
  /** The shorter line the item keeps when `line` does not fit. Absent when the item is shown whole or not at all. */
  idLine?: string;
}

export interface SelectedBlock {
  /** The block text, lines joined by a line break, or an empty string when nothing fits. */
  text: string;
  /** How many items the block left out. */
  omitted: number;
}

/** Characters of a text, counted as code points, so a CJK character counts as one. */
export function charsOf(text: string): number {
  return Array.from(text).length;
}

function omittedNote(count: number): string {
  return `${count} memory item${count === 1 ? '' : 's'} omitted; use recall_search`;
}

/** Keeps the items that fit in `limit`, in order, up to the first one that does not fit, and counts the rest. */
function fill(items: readonly BlockItem[], limit: number): { lines: string[]; omitted: number } {
  const lines: string[] = [];
  let used = 0;
  const place = (line: string): boolean => {
    const cost = lines.length === 0 ? charsOf(line) : used + 1 + charsOf(line);
    if (cost > limit) return false;
    lines.push(line);
    used = cost;
    return true;
  };
  let next = 0;
  while (next < items.length) {
    const item = items[next];
    const kept = place(item.line) || (item.idLine !== undefined && place(item.idLine));
    if (!kept) break;
    next += 1;
  }
  return { lines, omitted: items.length - next };
}

/**
 * The block text for `items` within `limit` characters. When items are left out, the block ends with the count, and the room
 * for that line is kept back before the items are picked.
 */
export function selectBlock(items: readonly BlockItem[], limit: number): SelectedBlock {
  const first = fill(items, limit);
  if (first.omitted === 0) return { text: first.lines.join('\n'), omitted: 0 };
  // The count has at most as many digits as there are items, so this reserve always holds the final line.
  const reserve = charsOf(omittedNote(items.length)) + 1;
  const picked = fill(items, limit - reserve);
  const note = omittedNote(picked.omitted);
  if (charsOf(note) > limit) return { text: '', omitted: picked.omitted };
  return { text: [...picked.lines, note].join('\n'), omitted: picked.omitted };
}
