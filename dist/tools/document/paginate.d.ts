/**
 * Pages of the units of a document. A page holds the units from `offset` on, as many as `limit` allows and as fit in
 * PAGE_TEXT_BYTES, and it says where the next page starts. Every unit fits a page on its own (see units.ts), so a page
 * always holds at least one unit and no unit is cut: every part of the document has an offset.
 */
import { type Document } from './units.js';
export interface Page {
    /** The Markdown of the units from `from` up to `to`. */
    text: string;
    from: number;
    to: number;
    /** The number of units in the document. */
    count: number;
}
export declare function pageOf(doc: Document, offset: number, limit: number | undefined): Page;
