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
/** The first `count` code points of the text. */
export declare function cpSlice(text: string, count: number): string;
/** The longest prefix of the text, cut at a code point, that is at most `bytes` bytes in UTF-8. */
export declare function cpSliceBytes(text: string, bytes: number): string;
/**
 * The items that go into the recalled block: at most 3, the block within 1200 bytes. An item that does not fit is left
 * out, so the caller records only the items returned here as injected.
 */
export declare function recalledItemsFit(items: MemoryItem[]): MemoryItem[];
/** The recalled items as a block: at most 3 items, each at most 220 characters with its id, the block within 1200 bytes. */
export declare function recalledBlock(items: MemoryItem[]): string;
/** The pointer for items without their text: titles and ids for wiki_read, within 300 bytes. */
export declare function pointerBlock(items: PointerItem[]): string;
/**
 * The items, in order, whose changes fit the reminder block within 600 bytes. An item that does not fit is left out and
 * the next ones are still tried. The caller updates its record only for the items returned here, so a left-out change is
 * reported on a later turn, once the earlier ones are cleared. Each change fits the block alone (see the byte caps).
 */
export declare function keepChangesFit<T>(items: T[], change: (item: T) => ChangeItem): T[];
/** The reminder about items that changed or went away since they were recalled, within 600 bytes. */
export declare function changesBlock(changes: ChangeItem[]): string;
/** The list for the summary before a compaction: id and preview of each item injected in the session, within 1500 characters. */
export declare function precompactBlock(items: Array<{
    id: string;
    preview: string;
}>): string;
/** A one-line hint from the judge, within 200 characters. */
export declare function hintBlock(sentence: string): string;
/** The label index at session start, capped at 4000 characters when the recall switch is on. */
export declare function capLabelIndex(text: string): string;
