/**
 * Text blocks of the recall hook, each within its budget. Budgets are in bytes where the host reads bytes
 * and in characters where the text is read as characters. Nothing here decides what is recalled.
 */

export interface MemoryItem {
  id: string;
  text: string;
}

export interface PointerItem {
  id: string;
  title: string;
}

export interface ChangeItem {
  id: string;
  /** Set when the item is no longer served: deleted, withdrawn, superseded, conflicted or expired. */
  removed?: boolean;
  /** Text as recalled and text now, when the item still exists with other content. */
  before?: string;
  after?: string;
}

const RECALLED_BYTES = 1200;
const RECALLED_ITEMS = 3;
const ITEM_CHARS = 220;
const POINTER_BYTES = 300;
const CHANGES_BYTES = 600;
/** Byte caps of one changed item's id and of its before and after text: any one change fits the block alone. */
const CHANGE_ID_BYTES = 120;
const CHANGE_TEXT_BYTES = 160;
const PRECOMPACT_CHARS = 1500;
const HINT_CHARS = 200;
const LABEL_INDEX_CHARS = 4000;
const CHANGES_HEADER = 'Long-term memories recalled earlier in this conversation have changed since. Prefer their current state.';

/** The first `count` code points of the text. */
export function cpSlice(text: string, count: number): string {
  return Array.from(text).slice(0, count).join('');
}

/** The longest prefix of the text, cut at a code point, that is at most `bytes` bytes in UTF-8. */
export function cpSliceBytes(text: string, bytes: number): string {
  let out = '';
  let used = 0;
  for (const char of text) {
    used += Buffer.byteLength(char, 'utf8');
    if (used > bytes) break;
    out += char;
  }
  return out;
}

// The envelope tags of the recall hook and of the host. A stored text that contains one would end the envelope early.
const ENVELOPE_TAG = /<(\/?)(recalled-memory|system-reminder)/gi;

/** One line of text, with the envelope tags spelled out so that no stored text can close the envelope. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').replace(ENVELOPE_TAG, '&lt;$1$2').trim();
}

function bytesOf(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function recalledLine(item: MemoryItem): string {
  return cpSlice(`- ${oneLine(item.id)}: ${oneLine(item.text)}`, ITEM_CHARS);
}

function recalledWrap(lines: string[]): string {
  return ['<recalled-memory>', ...lines, '</recalled-memory>'].join('\n');
}

/**
 * The items that go into the recalled block: at most 3, the block within 1200 bytes. An item that does not fit is left
 * out, so the caller records only the items returned here as injected.
 */
export function recalledItemsFit(items: MemoryItem[]): MemoryItem[] {
  const kept: MemoryItem[] = [];
  for (const item of items.slice(0, RECALLED_ITEMS)) {
    if (bytesOf(recalledWrap([...kept, item].map(recalledLine))) > RECALLED_BYTES) break;
    kept.push(item);
  }
  return kept;
}

/** The recalled items as a block: at most 3 items, each at most 220 characters with its id, the block within 1200 bytes. */
export function recalledBlock(items: MemoryItem[]): string {
  const kept = recalledItemsFit(items);
  if (kept.length === 0) return '';
  return recalledWrap(kept.map(recalledLine));
}

/** The pointer for items without their text: titles and ids for wiki_read, within 300 bytes. */
export function pointerBlock(items: PointerItem[]): string {
  let text = 'Pamięć może zawierać:';
  for (const item of items) {
    const next = `${text} [${oneLine(item.id)}] ${cpSlice(oneLine(item.title), 80)};`;
    if (bytesOf(next) > POINTER_BYTES) break;
    text = next;
  }
  return text === 'Pamięć może zawierać:' ? '' : text;
}

/** The whole reminder block for the changes given, with no budget applied. */
function renderChanges(changes: ChangeItem[]): string {
  const removed = changes.filter(change => change.removed);
  const updated = changes.filter(change => !change.removed);
  const idOf = (change: ChangeItem): string => cpSliceBytes(oneLine(change.id), CHANGE_ID_BYTES);
  const out: string[] = [];
  if (removed.length > 0) {
    out.push('No longer in memory (deleted, invalidated, or expired):', ...removed.map(change => `- ${idOf(change)}`));
  }
  for (const change of updated) {
    out.push(
      `- Updated: ${idOf(change)}`,
      `  Recalled as: ${cpSliceBytes(oneLine(change.before ?? ''), CHANGE_TEXT_BYTES)}`,
      `  Now: ${cpSliceBytes(oneLine(change.after ?? ''), CHANGE_TEXT_BYTES)}`,
    );
  }
  if (out.length === 0) return '';
  return [CHANGES_HEADER, ...out].join('\n');
}

/**
 * The items, in order, whose changes fit the reminder block within 600 bytes. An item that does not fit is left out and
 * the next ones are still tried. The caller updates its record only for the items returned here, so a left-out change is
 * reported on a later turn, once the earlier ones are cleared. Each change fits the block alone (see the byte caps).
 */
export function keepChangesFit<T>(items: T[], change: (item: T) => ChangeItem): T[] {
  const kept: T[] = [];
  for (const item of items) {
    if (bytesOf(renderChanges([...kept, item].map(change))) <= CHANGES_BYTES) kept.push(item);
  }
  return kept;
}

/** The reminder about items that changed or went away since they were recalled, within 600 bytes. */
export function changesBlock(changes: ChangeItem[]): string {
  return renderChanges(keepChangesFit(changes, change => change));
}

/** The list for the summary before a compaction: id and preview of each item injected in the session, within 1500 characters. */
export function precompactBlock(items: Array<{ id: string; preview: string }>): string {
  const header = 'Memory recalled earlier in this session. Keep these items in the summary:';
  const lines: string[] = [];
  for (const item of items) {
    const line = cpSlice(`- ${oneLine(item.id)}: ${oneLine(item.preview)}`, ITEM_CHARS);
    if ([header, ...lines, line].join('\n').length > PRECOMPACT_CHARS) break;
    lines.push(line);
  }
  if (lines.length === 0) return '';
  return [header, ...lines].join('\n');
}

/** A one-line hint from the judge, within 200 characters. */
export function hintBlock(sentence: string): string {
  return `Memory note: ${cpSlice(oneLine(sentence), HINT_CHARS)}`;
}

/** The label index at session start, capped at 4000 characters when the recall switch is on. */
export function capLabelIndex(text: string): string {
  return text.slice(0, LABEL_INDEX_CHARS);
}
