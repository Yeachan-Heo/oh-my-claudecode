/**
 * Text of the Office Open XML packages docx, xlsx and pptx, for document_read. The parts are read through the package
 * loader, and each part is parsed by the XML reader in xml.ts. The result is the units of the document (see units.ts).
 *
 * Element names are compared without their namespace prefix (w:p is p). Attribute names are compared as written
 * (r:id, w:val).
 */
import type { OpenArchive } from '../archive-reader.js';
import { partLoader, relationshipsOf, requirePart, type PartLoader } from './package.js';
import { addSheet, addText, newDocument, markdownTable, type Document } from './units.js';
import { descendants, elements, plainText, textOf, type XmlElement } from './xml.js';

/** The most columns of a worksheet (column XFD). */
const MAX_COLUMNS = 16384;

export type OoxmlKind = 'docx' | 'xlsx' | 'pptx';

const PHONETIC_RUNS: ReadonlySet<string> = new Set(['rPh']);
const FIELDS: ReadonlySet<string> = new Set(['fld']);

/** The units of a package. The package must be a zip, opened by the caller. */
export async function readOoxml(archive: OpenArchive, kind: OoxmlKind): Promise<Document> {
  const load = partLoader(archive);
  const readers: Record<OoxmlKind, (load: PartLoader) => Promise<Document>> = {
    docx: readDocx,
    xlsx: readXlsx,
    pptx: readPptx,
  };
  return readers[kind](load);
}

// ---------------------------------------------------------------------------
// docx: word/document.xml. Headings Heading1 to Heading6 become # to ######, tables become Markdown tables.
// ---------------------------------------------------------------------------

async function readDocx(load: PartLoader): Promise<Document> {
  const doc = await requirePart(load, 'word/document.xml', 'docx');
  const body = descendants(doc, 'body')[0];
  if (!body) throw new Error('Not a docx file: word/document.xml has no body');
  const out = newDocument();
  docxBlocks(body, out);
  return out;
}

/** The paragraphs and tables of a body, in order. Content controls wrap their content, so they are entered. */
function docxBlocks(container: XmlElement, out: Document): void {
  for (const child of elements(container)) {
    if (child.name === 'p') addText(out, paragraphMarkdown(child));
    else if (child.name === 'tbl') addText(out, tableMarkdown(child));
    else if (child.name === 'sdt' || child.name === 'sdtContent') docxBlocks(child, out);
  }
}

function paragraphMarkdown(p: XmlElement): string {
  const text = textOf(p, 't').trim();
  if (text === '') return '';
  const style = descendants(p, 'pStyle')[0]?.attrs.get('w:val') ?? '';
  const heading = /^Heading([1-6])$/.exec(style);
  return heading ? `${'#'.repeat(Number(heading[1]))} ${text}` : text;
}

function tableMarkdown(tbl: XmlElement): string {
  const rows = elements(tbl, 'tr').map((tr) =>
    elements(tr, 'tc').map((tc) =>
      descendants(tc, 'p')
        .map((p) => textOf(p, 't').trim())
        .filter((text) => text !== '')
        .join(' '),
    ),
  );
  return markdownTable(rows);
}

// ---------------------------------------------------------------------------
// xlsx: every sheet of the workbook, in workbook order, as a table under its name.
// ---------------------------------------------------------------------------

async function readXlsx(load: PartLoader): Promise<Document> {
  const workbookPart = 'xl/workbook.xml';
  const workbook = await requirePart(load, workbookPart, 'xlsx');
  const relations = await relationshipsOf(load, workbookPart);
  const sharedRoot = await load('xl/sharedStrings.xml');
  const strings = sharedRoot ? descendants(sharedRoot, 'si').map((si) => sharedStringText(si)) : [];
  const out = newDocument();
  for (const sheet of descendants(workbook, 'sheet')) {
    const name = sheet.attrs.get('name') ?? '';
    const relation = relations.find((rel) => rel.id === sheet.attrs.get('r:id'));
    if (!relation) throw new Error(`Not an xlsx file: sheet ${name} has no relationship`);
    addSheet(out, name, sheetRows(await requirePart(load, relation.part, 'xlsx'), strings));
  }
  return out;
}

/** The rows of a worksheet that hold a value. Cells are placed by their reference, and gaps are empty cells. */
function sheetRows(sheet: XmlElement, strings: string[]): string[][] {
  const rows: string[][] = [];
  for (const row of descendants(sheet, 'row')) {
    const cells: string[] = [];
    for (const cell of elements(row, 'c')) {
      const ref = cell.attrs.get('r');
      const column = ref === undefined ? cells.length : columnIndex(ref);
      cells[column] = cellText(cell, strings);
    }
    const filled = Array.from({ length: cells.length }, (_, index) => cells[index] ?? '');
    if (filled.some((text) => text !== '')) rows.push(filled);
  }
  return rows;
}

/** The 0-based column of a cell reference such as B3. */
function columnIndex(ref: string): number {
  const match = /^([A-Za-z]+)/.exec(ref);
  if (!match) throw new Error(`Malformed cell reference: ${ref}`);
  let index = 0;
  for (const letter of match[1].toUpperCase()) {
    index = index * 26 + (letter.charCodeAt(0) - 64);
    if (index > MAX_COLUMNS) throw new Error(`Cell is outside the ${MAX_COLUMNS} columns: ${ref}`);
  }
  return index - 1;
}

/** The value of a cell: a shared string, an inline string, or the cached value of a formula or a number. */
function cellText(cell: XmlElement, strings: string[]): string {
  const type = cell.attrs.get('t');
  if (type === 'inlineStr') {
    const inline = elements(cell, 'is')[0];
    return inline ? sharedStringText(inline) : '';
  }
  const value = elements(cell, 'v')[0];
  const text = value ? plainText(value) : '';
  return type === 's' ? (strings[Number(text)] ?? '') : text;
}

/** The text of a shared or inline string: its text runs. A phonetic run is not part of the string. */
function sharedStringText(si: XmlElement): string {
  return textOf(si, 't', PHONETIC_RUNS);
}

// ---------------------------------------------------------------------------
// pptx: the slides in presentation order, each as a section with its text and its notes.
// ---------------------------------------------------------------------------

async function readPptx(load: PartLoader): Promise<Document> {
  const presentationPart = 'ppt/presentation.xml';
  const presentation = await requirePart(load, presentationPart, 'pptx');
  const relations = await relationshipsOf(load, presentationPart);
  const slideParts = descendants(presentation, 'sldId').map((slideId) => {
    const relation = relations.find(
      (rel) => rel.type.endsWith('/slide') && rel.id === slideId.attrs.get('r:id'),
    );
    if (!relation) throw new Error('Not a pptx file: a slide has no relationship');
    return relation.part;
  });
  const out = newDocument();
  for (const [index, part] of slideParts.entries()) {
    const slide = await requirePart(load, part, 'pptx');
    const notes = await notesText(load, part);
    const body = paragraphTexts(slide).join('\n');
    addText(
      out,
      [`## Slide ${index + 1}`, body, notes === '' ? '' : `Notes:\n${notes}`].filter((block) => block !== '').join('\n\n'),
    );
  }
  return out;
}

async function notesText(load: PartLoader, slidePart: string): Promise<string> {
  const relation = (await relationshipsOf(load, slidePart)).find((rel) => rel.type.endsWith('/notesSlide'));
  if (!relation) return '';
  return paragraphTexts(await requirePart(load, relation.part, 'pptx')).join('\n');
}

/** The non-empty paragraphs under `root`, in order. Field runs such as slide numbers are left out. */
function paragraphTexts(root: XmlElement): string[] {
  return descendants(root, 'p')
    .map((p) => textOf(p, 't', FIELDS).trim())
    .filter((text) => text !== '');
}
