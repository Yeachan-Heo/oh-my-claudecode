/**
 * The units of a document: the paragraphs, table rows, slides and chapters that document_read reads, and the Markdown
 * they make. A page that holds rows of a table repeats the header row of its sheet, so every page reads as a table.
 *
 * A unit never has to be cut to fit a page: a text longer than a page is split into units when it is added, and a row
 * that would not fit a table of a page, with the header of its sheet, is added as a list of its cells, split the same way.
 */

/** The most units one document may have. A document with more is refused. */
export const MAX_DOCUMENT_UNITS = 200_000;

/**
 * The most bytes of the Markdown one page holds, its footer lines excluded (40 KB less 256 bytes for the footer). A unit
 * of at most this size fits a page on its own.
 */
export const PAGE_TEXT_BYTES = 40 * 1024 - 256;

/** The most bytes of text one document may give, in all its units. It bounds a string that many cells repeat. */
export const MAX_DOCUMENT_TEXT_BYTES = 64 * 1024 * 1024;

/** Control characters other than tab, line feed and carriage return. A numeric reference may name one (&#27;). */
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

/** The most columns of a row in a Markdown table. A wider row is written as a list of its cells. */
const MAX_TABLE_COLUMNS = 1024;

export type Unit = { kind: 'text'; text: string } | { kind: 'row'; sheet: number; header: boolean; cells: string[] };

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

export function newDocument(): Document {
  return { units: [], sheets: [], bytes: 0 };
}

export function tooManyUnits(): Error {
  return new Error(`Document has more than ${MAX_DOCUMENT_UNITS} units. Extract a part of it with a dedicated tool.`);
}

function pushUnit(doc: Document, unit: Unit): void {
  if (doc.units.length >= MAX_DOCUMENT_UNITS) throw tooManyUnits();
  doc.units.push(unit);
}

/** The text without control characters other than tab, line feed and carriage return. */
export function withoutControls(text: string): string {
  return text.replace(CONTROL_CHARS, '');
}

/** Counts `bytes` of text against the limit of the document. */
function takeBytes(doc: Document, bytes: number): void {
  doc.bytes += bytes;
  if (doc.bytes > MAX_DOCUMENT_TEXT_BYTES) {
    throw new Error(
      `Document too large: its text exceeds ${MAX_DOCUMENT_TEXT_BYTES} bytes. Extract a part of it with a dedicated tool.`,
    );
  }
}

/** Adds a text unit, or several when the text is longer than a page. Empty text is not a unit. */
export function addText(doc: Document, text: string): void {
  takeBytes(doc, Buffer.byteLength(text));
  pushText(doc, text);
}

function pushText(doc: Document, text: string): void {
  if (text === '') return;
  for (const part of splitText(text, PAGE_TEXT_BYTES)) pushUnit(doc, { kind: 'text', text: part });
}

/**
 * Adds a sheet: its rows become row units, the first row being the header. A sheet without rows is one text unit that
 * says so.
 */
export function addSheet(doc: Document, name: string, rows: string[][]): void {
  if (rows.length === 0) {
    addText(doc, `## ${name}\n\n(empty sheet)`);
    return;
  }
  const sheet = doc.sheets.length;
  doc.sheets.push({ name, header: rows[0] });
  addRows(doc, sheet, rows);
}

/**
 * Adds a table without a name, such as a docx table: its rows become row units like the rows of a sheet, so that a page
 * ends between two rows. A table without rows adds nothing.
 */
export function addTable(doc: Document, rows: string[][]): void {
  if (rows.length === 0) return;
  const sheet = doc.sheets.length;
  doc.sheets.push({ header: rows[0] });
  addRows(doc, sheet, rows);
}

/**
 * Adds the rows of a sheet. A row is a row unit when its table, with the header of the sheet, fits a page and has no more
 * than MAX_TABLE_COLUMNS columns. Any other row is added as text: a list of its cells.
 */
function addRows(doc: Document, sheet: number, rows: string[][]): void {
  const { name, header } = doc.sheets[sheet];
  const heading = name === undefined ? '' : `## ${name}\n\n`;
  const headerBytes = cellsBytes(header);
  rows.forEach((cells, index) => {
    const isHeader = index === 0;
    const width = Math.max(header.length, cells.length);
    // Counted before the row is rendered, so a text that many cells repeat is refused before it is built.
    takeBytes(doc, cells.reduce((sum, cell) => sum + Buffer.byteLength(cell), 0));
    const bytes = isHeader ? tableBytes(1, headerBytes, width) : tableBytes(2, headerBytes + cellsBytes(cells), width);
    if (width <= MAX_TABLE_COLUMNS && Buffer.byteLength(heading) + bytes <= PAGE_TEXT_BYTES) {
      pushUnit(doc, { kind: 'row', sheet, header: isHeader, cells });
    } else {
      pushText(doc, `${heading}${wideRow(cells)}`);
    }
  });
}

/** The Markdown of the units from `from` up to `to` (exclusive). Units are joined by a blank line. */
export function renderUnits(doc: Document, from: number, to: number): string {
  const parts: string[] = [];
  let index = from;
  while (index < to) {
    const unit = doc.units[index];
    if (unit.kind === 'text') {
      parts.push(unit.text);
      index++;
      continue;
    }
    const sheet = doc.sheets[unit.sheet];
    const body: string[][] = [sheet.header];
    while (index < to) {
      const row = doc.units[index];
      if (row.kind !== 'row' || row.sheet !== unit.sheet) break;
      if (!row.header) body.push(row.cells);
      index++;
    }
    const heading = sheet.name === undefined ? '' : `## ${sheet.name}\n\n`;
    parts.push(`${heading}${markdownTable(body)}`);
  }
  return parts.join('\n\n');
}

/** A row that is not a table row, as a list of its non-empty cells by their column number. */
function wideRow(cells: string[]): string {
  const lines = cells.flatMap((text, index) =>
    text === '' ? [] : [`- column ${index + 1}: ${escapeLine(text)}`],
  );
  return [`(a row of ${cells.length} columns, written as a list of its cells)`, ...lines].join('\n');
}

/** A Markdown table. The first row is the header, and every row is padded to the widest one. */
export function markdownTable(rows: string[][]): string {
  const width = rows.reduce((max, row) => Math.max(max, row.length), 0);
  if (width === 0) return '';
  const line = (cells: string[]): string =>
    `| ${Array.from({ length: width }, (_, index) => escapeCell(cells[index] ?? '')).join(' | ')} |`;
  const [header, ...body] = rows;
  const divider = `| ${Array.from({ length: width }, () => '---').join(' | ')} |`;
  return [line(header), divider, ...body.map(line)].join('\n');
}

/**
 * The bytes of the cells of a row, escaped as they are in a table. A row read from a sheet is sparse: a column nobody wrote
 * is a hole of the array, and it counts as an empty cell.
 */
function cellsBytes(cells: string[]): number {
  let bytes = 0;
  for (let index = 0; index < cells.length; index++) bytes += Buffer.byteLength(escapeCell(cells[index] ?? ''));
  return bytes;
}

/**
 * An upper bound of the bytes of a Markdown table of `rows` rows, with `cells` bytes of cells in all and `width` columns.
 * It counts the padding of the widest row, the divider and the line breaks.
 */
function tableBytes(rows: number, cells: number, width: number): number {
  return cells + rows * (3 * width + 2) + 6 * width + 1;
}

/** The text in parts of at most `limit` bytes each, cut between characters. A text within the limit is one part. */
function splitText(text: string, limit: number): string[] {
  if (Buffer.byteLength(text) <= limit) return [text];
  const parts: string[] = [];
  let part = '';
  let size = 0;
  for (const char of text) {
    const bytes = utf8Bytes(char);
    if (size + bytes > limit) {
      parts.push(part);
      part = '';
      size = 0;
    }
    part += char;
    size += bytes;
  }
  parts.push(part);
  return parts;
}

/** The bytes of one character in UTF-8. */
function utf8Bytes(char: string): number {
  const code = char.codePointAt(0) ?? 0;
  if (code < 0x80) return 1;
  if (code < 0x800) return 2;
  if (code < 0x10000) return 3;
  return 4;
}

function escapeLine(text: string): string {
  return text.replace(/\r\n|\r|\n/g, ' ');
}

function escapeCell(text: string): string {
  return escapeLine(text).replace(/\t/g, ' ').replace(/\|/g, '\\|');
}
