/**
 * The units of a document: the paragraphs, table rows, slides and chapters that document_read reads, and the Markdown
 * they make. A page that holds rows of a table repeats the header row of its sheet, so every page reads as a table.
 *
 * A unit never has to be cut to fit a page: a text longer than a page is split into units when it is added, and a row
 * that would not fit a table of a page, with the header of its sheet, is added as a list of its cells, split the same way.
 */
/** The most units one document may have. A document with more is refused. */
export declare const MAX_DOCUMENT_UNITS = 200000;
/**
 * The most bytes of the Markdown one page holds, its footer lines excluded (40 KB less 256 bytes for the footer). A unit
 * of at most this size fits a page on its own.
 */
export declare const PAGE_TEXT_BYTES: number;
/** The most bytes of text one document may give, in all its units. It bounds a string that many cells repeat. */
export declare const MAX_DOCUMENT_TEXT_BYTES: number;
export type Unit = {
    kind: 'text';
    text: string;
} | {
    kind: 'row';
    sheet: number;
    header: boolean;
    cells: string[];
};
export interface Sheet {
    /** The name under which the table is headed. A table without a name (a docx table) has no heading. */
    name?: string;
    /** The first row of the sheet, the header of its table. */
    header: string[];
}
export interface Document {
    units: Unit[];
    sheets: Sheet[];
    /** The bytes of the text taken so far. */
    bytes: number;
}
export declare function newDocument(): Document;
export declare function tooManyUnits(): Error;
/** The text without control characters other than tab, line feed and carriage return. */
export declare function withoutControls(text: string): string;
/** Adds a text unit, or several when the text is longer than a page. Empty text is not a unit. */
export declare function addText(doc: Document, text: string): void;
/**
 * Adds a sheet: its rows become row units, the first row being the header. A sheet without rows is one text unit that
 * says so.
 */
export declare function addSheet(doc: Document, name: string, rows: string[][]): void;
/**
 * Adds a table without a name, such as a docx table: its rows become row units like the rows of a sheet, so that a page
 * ends between two rows. A table without rows adds nothing.
 */
export declare function addTable(doc: Document, rows: string[][]): void;
/** The Markdown of the units from `from` up to `to` (exclusive). Units are joined by a blank line. */
export declare function renderUnits(doc: Document, from: number, to: number): string;
/** A Markdown table. The first row is the header, and every row is padded to the widest one. */
export declare function markdownTable(rows: string[][]): string;
