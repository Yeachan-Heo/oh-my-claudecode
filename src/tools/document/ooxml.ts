/**
 * Text of the Office Open XML packages docx, xlsx and pptx, for document_read. The parts are read through the package
 * loader, and each part is parsed by the XML reader in xml.ts. The result is the units of the document (see units.ts).
 *
 * Element names are compared without their namespace prefix (w:p is p). Attribute names are compared as written
 * (r:id, w:val).
 */
import type { OpenArchive } from '../archive-reader.js';
import { partLoader, relationshipsOf, requirePart, type PartLoader } from './package.js';
import { addSheet, addTable, addText, newDocument, type Document } from './units.js';
import { descendants, elements, isFallbackOfChoice, plainText, textOf, type XmlElement } from './xml.js';

/** The most columns of a worksheet (column XFD). */
const MAX_COLUMNS = 16384;

export type OoxmlKind = 'docx' | 'xlsx' | 'pptx';

const PHONETIC_RUNS: ReadonlySet<string> = new Set(['rPh']);
const FIELDS: ReadonlySet<string> = new Set(['fld']);
/**
 * The elements of a tracked change that are not accepted text: a move keeps its source in w:moveFrom, and a deletion is w:del.
 * Only the text that stays is read, so a moved text appears once and a deleted hyphen or tab adds nothing.
 */
const NOT_ACCEPTED: ReadonlySet<string> = new Set(['moveFrom', 'del']);
/** The body-level wrappers whose paragraphs and tables are part of the body: content controls, custom XML and alternate content. */
const DOCX_WRAPPERS: ReadonlySet<string> = new Set(['sdt', 'sdtContent', 'customXml', 'AlternateContent', 'Choice', 'Fallback']);
/** The English id that Word and LibreOffice give the built-in heading styles, used when styles.xml is not there. */
const ENGLISH_HEADING_ID = /^Heading([1-6])$/;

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
  const headings = headingLevels(await load('word/styles.xml'));
  const out = newDocument();
  docxBlocks(body, headings, out);
  return out;
}

/**
 * The paragraphs and tables of a body, in order. Content controls, custom XML and alternate content wrap their content, so they
 * are entered; the Fallback of an alternate content block is left out when it has a Choice.
 */
function docxBlocks(container: XmlElement, headings: ReadonlyMap<string, number>, out: Document): void {
  for (const child of elements(container)) {
    if (child.name === 'p') addText(out, paragraphMarkdown(child, headings));
    else if (child.name === 'tbl') addTable(out, tableRows(child));
    else if (DOCX_WRAPPERS.has(child.name) && !isFallbackOfChoice(container, child)) docxBlocks(child, headings, out);
  }
}

function paragraphMarkdown(p: XmlElement, headings: ReadonlyMap<string, number>): string {
  const text = textOf(p, 't', NOT_ACCEPTED).trim();
  if (text === '') return '';
  const style = descendants(p, 'pStyle')[0]?.attrs.get('w:val') ?? '';
  const english = ENGLISH_HEADING_ID.exec(style);
  const level = headings.get(style) ?? (english ? Number(english[1]) : outlineLevelOf(p));
  return level ? `${'#'.repeat(level)} ${text}` : text;
}

/**
 * The heading level of each paragraph style, by style id. Word keeps the English name of a built-in style (`heading 1`) in
 * every language, so the name finds the level of a German `berschrift1` or a Polish `Nagwek1`. Other styles use their outline
 * level. A style that is neither is left out.
 */
function headingLevels(styles: XmlElement | undefined): Map<string, number> {
  const levels = new Map<string, number>();
  if (!styles) return levels;
  for (const style of descendants(styles, 'style')) {
    const id = style.attrs.get('w:styleId');
    if (style.attrs.get('w:type') !== 'paragraph' || !id) continue;
    const name = elements(style, 'name')[0]?.attrs.get('w:val') ?? '';
    const named = /^heading ([1-6])$/i.exec(name);
    const level = named ? Number(named[1]) : outlineLevelOf(style);
    if (level) levels.set(id, level);
  }
  return levels;
}

/** The heading level (1 to 6) of the w:outlineLvl under `el`: outline level 0 is level 1. Outline levels 6 to 8 are not headings. */
function outlineLevelOf(el: XmlElement): number | undefined {
  const value = descendants(el, 'outlineLvl')[0]?.attrs.get('w:val');
  return value !== undefined && /^[0-5]$/.test(value) ? Number(value) + 1 : undefined;
}

/** The rows of a table, each a list of its cell texts. */
function tableRows(tbl: XmlElement): string[][] {
  return elements(tbl, 'tr').map((tr) =>
    elements(tr, 'tc').map((tc) =>
      descendants(tc, 'p')
        .map((p) => textOf(p, 't', NOT_ACCEPTED).trim())
        .filter((text) => text !== '')
        .join(' '),
    ),
  );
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

/**
 * The rows of a worksheet that hold a value. Cells are placed by their reference. Only the cells with text are kept, so a
 * styled cell with no value takes no column. A value far to the right still sets the width of its table (see markdownTable).
 */
function sheetRows(sheet: XmlElement, strings: string[]): string[][] {
  const rows: string[][] = [];
  for (const row of descendants(sheet, 'row')) {
    const cells: string[] = [];
    let next = 0;
    for (const cell of elements(row, 'c')) {
      const ref = cell.attrs.get('r');
      const column = ref === undefined ? next : columnIndex(ref);
      const text = cellText(cell, strings);
      if (text !== '') cells[column] = text;
      next = column + 1;
    }
    if (cells.length > 0) rows.push(cells);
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
