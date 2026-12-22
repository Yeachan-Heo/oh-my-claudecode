/**
 * The units of a document: the paragraphs, table rows, slides and chapters that document_read reads, and the Markdown
 * they make. A page that holds rows of a table repeats the header row of its sheet, so every page reads as a table.
 */

/** The most units one document may have. A document with more is refused. */
export const MAX_DOCUMENT_UNITS = 200_000;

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
}

export function newDocument(): Document {
  return { units: [], sheets: [] };
}

export function tooManyUnits(): Error {
  return new Error(`Document has more than ${MAX_DOCUMENT_UNITS} units. Extract a part of it with a dedicated tool.`);
}

function pushUnit(doc: Document, unit: Unit): void {
  if (doc.units.length >= MAX_DOCUMENT_UNITS) throw tooManyUnits();
  doc.units.push(unit);
}

/** Adds a text unit. Empty text is not a unit. */
export function addText(doc: Document, text: string): void {
  if (text !== '') pushUnit(doc, { kind: 'text', text });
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
  rows.forEach((cells, index) => pushUnit(doc, { kind: 'row', sheet, header: index === 0, cells }));
}

/**
 * Adds a table without a name, such as a docx table: its rows become row units like the rows of a sheet, so that a page
 * ends between two rows. A table without rows adds nothing.
 */
export function addTable(doc: Document, rows: string[][]): void {
  if (rows.length === 0) return;
  const sheet = doc.sheets.length;
  doc.sheets.push({ header: rows[0] });
  rows.forEach((cells, index) => pushUnit(doc, { kind: 'row', sheet, header: index === 0, cells }));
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
    const heading = sheet.name === undefined ? '' : `## ${sheet.name}\n\n`;
    if (unit.cells.length > MAX_TABLE_COLUMNS) {
      parts.push(`${heading}${wideRow(unit.cells)}`);
      index++;
      continue;
    }
    const body: string[][] = [sheet.header];
    while (index < to) {
      const row = doc.units[index];
      if (row.kind !== 'row' || row.sheet !== unit.sheet || row.cells.length > MAX_TABLE_COLUMNS) break;
      if (!row.header) body.push(row.cells);
      index++;
    }
    parts.push(`${heading}${markdownTable(body)}`);
  }
  return parts.join('\n\n');
}

/** A row too wide for a table, as a list of its non-empty cells by their column number. */
function wideRow(cells: string[]): string {
  const lines = cells.flatMap((text, index) =>
    text === '' ? [] : [`- column ${index + 1}: ${escapeLine(text)}`],
  );
  return [`(a row of ${cells.length} columns, written as a list of its cells)`, ...lines].join('\n');
}

/** The most columns of a row in a Markdown table. A wider row is written as a list of its cells, so that a page keeps its table. */
const MAX_TABLE_COLUMNS = 1024;

/** The most bytes of the header and the divider of a table. A wider header is not written: a note gives its width instead. */
const MAX_TABLE_HEADER_BYTES = 64 * 1024;

/** A Markdown table. The first row is the header, and every row is padded to the widest one. */
export function markdownTable(rows: string[][]): string {
  const width = rows.reduce((max, row) => Math.max(max, row.length), 0);
  if (width === 0) return '';
  const line = (cells: string[]): string =>
    `| ${Array.from({ length: width }, (_, index) => escapeCell(cells[index] ?? '')).join(' | ')} |`;
  const [header, ...body] = rows;
  const headerLine = line(header);
  const divider = `| ${Array.from({ length: width }, () => '---').join(' | ')} |`;
  if (headerLine.length + divider.length > MAX_TABLE_HEADER_BYTES) {
    return `(a table of ${width} columns is not shown: its header is over 64 KB)`;
  }
  return [headerLine, divider, ...body.map(line)].join('\n');
}

function escapeLine(text: string): string {
  return text.replace(/\r\n|\r|\n/g, ' ');
}

function escapeCell(text: string): string {
  return escapeLine(text).replace(/\|/g, '\\|');
}
