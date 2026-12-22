/**
 * Text of the OpenDocument packages odt, ods and odp, for document_read. The text of all three is in content.xml: the
 * body of an odt is its text, an ods holds its tables as sheets, and an odp holds its pages as slides. The result is
 * the units of the document (see units.ts).
 */
import type { OpenArchive } from '../archive-reader.js';
import { partLoader, requirePart } from './package.js';
import {
  addSheet,
  addTable,
  addText,
  MAX_DOCUMENT_UNITS,
  newDocument,
  tooManyUnits,
  type Document,
} from './units.js';
import { descendants, elements, type XmlElement } from './xml.js';

export type OdfKind = 'odt' | 'ods' | 'odp';

/** The element that holds the content of each kind: the office:text, office:spreadsheet or office:presentation. */
const BODY_ELEMENT: Record<OdfKind, string> = { odt: 'text', ods: 'spreadsheet', odp: 'presentation' };

/** The most columns of a table row. A row with more is refused. */
const MAX_COLUMNS = 16384;

const NO_SKIP: ReadonlySet<string> = new Set<string>();
const ROW_GROUPS: ReadonlySet<string> = new Set(['table-row-group', 'table-header-rows', 'table-rows']);

/** The units of an OpenDocument package. The package must be a zip, opened by the caller. */
export async function readOdf(archive: OpenArchive, kind: OdfKind): Promise<Document> {
  const load = partLoader(archive);
  const content = await requirePart(load, 'content.xml', kind);
  const body = descendants(content, 'body')[0];
  const container = body && elements(body, BODY_ELEMENT[kind])[0];
  if (!container) throw new Error(`Not an ${kind} file: content.xml has no office:body ${BODY_ELEMENT[kind]}`);
  const out = newDocument();
  if (kind === 'odt') readOdtBlocks(container, out);
  else if (kind === 'ods') readOdsSheets(container, out);
  else readOdpSlides(container, out);
  return out;
}

/** The paragraphs, headings and tables of an odt body, in order. Lists, sections and frames are entered. */
function readOdtBlocks(container: XmlElement, out: Document): void {
  for (const child of elements(container)) {
    if (child.name === 'p') {
      addText(out, visibleText(child).trim());
    } else if (child.name === 'h') {
      const level = Math.min(Math.max(Number(child.attrs.get('text:outline-level')) || 1, 1), 6);
      const text = visibleText(child).trim();
      if (text !== '') addText(out, `${'#'.repeat(level)} ${text}`);
    } else if (child.name === 'table') {
      addTable(out, tableRows(child));
    } else if (child.name === 'tracked-changes') {
      // The text of a tracked deletion is kept here, not in the document body: it is left out.
      continue;
    } else {
      readOdtBlocks(child, out);
    }
  }
}

/** Each table of an ods body is a sheet, under its name. */
function readOdsSheets(container: XmlElement, out: Document): void {
  for (const table of elements(container, 'table')) {
    addSheet(out, table.attrs.get('table:name') ?? '', tableRows(table));
  }
}

/** Each page of an odp is a slide: its text, then the text of its notes. */
function readOdpSlides(container: XmlElement, out: Document): void {
  elements(container, 'page').forEach((page, index) => {
    const body = paragraphsOf(page, new Set(['notes'])).join('\n');
    const notesElement = elements(page, 'notes')[0];
    const notes = notesElement ? paragraphsOf(notesElement, NO_SKIP).join('\n') : '';
    addText(
      out,
      [`## Slide ${index + 1}`, body, notes === '' ? '' : `Notes:\n${notes}`].filter((block) => block !== '').join('\n\n'),
    );
  });
}

/**
 * The rows of a table that hold a value, each as its cells. A row that repeats is expanded, and a cell that repeats
 * is expanded within its row. Trailing empty cells are left out.
 */
function tableRows(table: XmlElement): string[][] {
  const rows: string[][] = [];
  let width = 0;
  for (const row of rowElements(table)) {
    const cells = rowCells(row);
    if (cells.length === 0) continue;
    const count = repeatCount(row, 'table:number-rows-repeated');
    if (rows.length + count > MAX_DOCUMENT_UNITS) throw tooManyUnits();
    width = Math.max(width, cells.length);
    if ((rows.length + count) * width > MAX_TABLE_CELLS) {
      throw new Error(`A table has more than ${MAX_TABLE_CELLS} cells. Extract a part of it with a dedicated tool.`);
    }
    for (let index = 0; index < count; index++) rows.push(cells);
  }
  return rows;
}

/** The most cells of one table, counted as its rows times its widest row: every row is written padded to that width. */
const MAX_TABLE_CELLS = 1_000_000;

/** The table-row elements of a table, in order. Row groups and header rows are entered. */
function rowElements(el: XmlElement): XmlElement[] {
  const rows: XmlElement[] = [];
  for (const child of elements(el)) {
    if (child.name === 'table-row') rows.push(child);
    else if (ROW_GROUPS.has(child.name)) {
      for (const inner of rowElements(child)) rows.push(inner);
    }
  }
  return rows;
}

/** The text of the cells of a row, with empty trailing cells left out. A row without a value has no cells. */
function rowCells(row: XmlElement): string[] {
  const cells: string[] = [];
  for (const cell of elements(row)) {
    if (cell.name !== 'table-cell' && cell.name !== 'covered-table-cell') continue;
    const repeat = repeatCount(cell, 'table:number-columns-repeated');
    if (cells.length + repeat > MAX_COLUMNS) throw new Error(`Table row has more than ${MAX_COLUMNS} columns`);
    const text = paragraphsOf(cell, NO_SKIP).join(' ');
    for (let index = 0; index < repeat; index++) cells.push(text);
  }
  while (cells.length > 0 && cells[cells.length - 1] === '') cells.pop();
  return cells;
}

/** The number of times an element repeats (its repeated-count attribute), at least 1. */
function repeatCount(el: XmlElement, attribute: string): number {
  const count = Number(el.attrs.get(attribute) ?? 1);
  return Number.isInteger(count) && count >= 1 ? count : 1;
}

/** The text of each paragraph and heading under `el`, in order, non-empty only. Elements named in `skip` are left out. */
function paragraphsOf(el: XmlElement, skip: ReadonlySet<string>): string[] {
  const found: string[] = [];
  collectParagraphs(el, skip, found);
  return found;
}

function collectParagraphs(el: XmlElement, skip: ReadonlySet<string>, found: string[]): void {
  for (const child of elements(el)) {
    if (skip.has(child.name) || child.name === 'annotation') continue;
    if (child.name === 'p' || child.name === 'h') {
      const text = visibleText(child).trim();
      if (text !== '') found.push(text);
    } else {
      collectParagraphs(child, skip, found);
    }
  }
}

/**
 * The text of an ODF paragraph. Runs of white space in the XML collapse to one space, as in ODF; text:s is its spaces,
 * text:tab a tab and text:line-break a new line. The phonetic annotation of a ruby (ruby-text) is not part of the text.
 */
function visibleText(el: XmlElement): string {
  let text = '';
  for (const child of el.children) {
    if (typeof child === 'string') {
      text += child.replace(/\s+/g, ' ');
      continue;
    }
    if (child.name === 'ruby-text' || child.name === 'annotation') continue;
    if (child.name === 's') text += ' '.repeat(Math.min(Number(child.attrs.get('text:c')) || 1, 1024));
    else if (child.name === 'tab') text += '\t';
    else if (child.name === 'line-break') text += '\n';
    else if (child.name === 'note') text += noteText(child);
    else if (child.name === 'text-box') text += boxText(child);
    else text += visibleText(child);
  }
  return text;
}

/** A footnote or endnote: its reference mark stays in place, and its text follows it in brackets. */
function noteText(note: XmlElement): string {
  const citation = elements(note, 'note-citation').map(visibleText).join('');
  const body = paragraphsOf(note, NO_SKIP).join(' ');
  return body === '' ? citation : `${citation} [${body}]`;
}

/** The paragraphs of a frame's text box, each on a line of its own, so that they do not run together. */
function boxText(box: XmlElement): string {
  const paragraphs = paragraphsOf(box, NO_SKIP);
  return paragraphs.length === 0 ? '' : `\n${paragraphs.join('\n')}\n`;
}
