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
import {
  chosenBranch,
  descendants,
  elements,
  MalformedXml,
  plainText,
  textOf,
  wrappedElements,
  type XmlElement,
} from './xml.js';

/** The most columns of a worksheet (column XFD). */
const MAX_COLUMNS = 16384;
/** The most characters of a number format code. Excel refuses a longer code, so a longer one shows no date. */
const MAX_FORMAT_CODE_CHARS = 255;
const SECONDS_PER_DAY = 86_400;
const DAY_MS = 86_400_000;

export type OoxmlKind = 'docx' | 'xlsx' | 'pptx';

/** How a number is shown by its cell style: as a date, as a time, or as both. */
interface DateShape {
  date: boolean;
  time: boolean;
  /** An elapsed time such as [h]:mm:ss, which is not wrapped at 24 hours. */
  elapsed: boolean;
  /** A value under one day is a time, and the date shows its time only when the value has a fraction (VALUE_DECIDED_IDS). */
  byValue: boolean;
}

/** The number formats of a workbook: the date shape of each cell style (its index in cellXfs), and the date system. */
interface NumberFormats {
  shapes: Array<DateShape | undefined>;
  date1904: boolean;
}


const PHONETIC_RUNS: ReadonlySet<string> = new Set(['rPh']);
const FIELDS: ReadonlySet<string> = new Set(['fld']);
/**
 * The CJK ids that are a date in one locale and a time in another (ECMA-376 18.8.30). They are read by value: a value under
 * one day is a time, a larger value is a date, and the date shows a time only when the value has a fraction.
 */
const VALUE_DECIDED_IDS: ReadonlySet<number> = new Set([34, 35, 55, 56]);
const VALUE_DECIDED_SHAPE: DateShape = { date: true, time: true, elapsed: false, byValue: true };

/**
 * The elements of a tracked change that are not accepted text: a move keeps its source in w:moveFrom, and a deletion is w:del.
 * Only the text that stays is read, so a moved text appears once and a deleted hyphen or tab adds nothing.
 */
const NOT_ACCEPTED: ReadonlySet<string> = new Set(['moveFrom', 'del']);
/** The English id that Word and LibreOffice give the built-in heading styles, used when styles.xml is not there. */
const ENGLISH_HEADING_ID = /^Heading([1-6])$/;

/**
 * The units of a package. The package must be a zip, opened by the caller. Its parts hold at most `elementLimit` elements
 * in all, and a part past that is refused as too large.
 */
export async function readOoxml(archive: OpenArchive, kind: OoxmlKind, elementLimit?: number): Promise<Document> {
  const load = partLoader(archive, elementLimit);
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
  // Heading names are optional: a styles part that does not parse leaves the headings unnamed, and the document is still read.
  const styles = await load('word/styles.xml').catch((error: unknown) => {
    if (error instanceof MalformedXml) return undefined;
    throw error;
  });
  const out = newDocument();
  docxBlocks(body, headingLevels(styles), out);
  return out;
}

/**
 * The paragraphs and tables of a body, in order. Content controls and custom XML wrap their content, so they are entered; of
 * an alternate content block only the chosen branch is read.
 */
function docxBlocks(container: XmlElement, headings: ReadonlyMap<string, number>, out: Document): void {
  for (const child of elements(container)) {
    if (child.name === 'p') addText(out, paragraphMarkdown(child, headings));
    else if (child.name === 'tbl') addTable(out, tableRows(child));
    else if (child.name === 'sdt' || child.name === 'sdtContent' || child.name === 'customXml') {
      docxBlocks(child, headings, out);
    } else if (child.name === 'AlternateContent') {
      const branch = chosenBranch(child);
      if (branch) docxBlocks(branch, headings, out);
    }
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
  return wrappedElements(tbl, 'tr')
    .map((tr) =>
      wrappedElements(tr, 'tc').map((tc) =>
        descendants(tc, 'p')
          .map((p) => textOf(p, 't', NOT_ACCEPTED).trim())
          .filter((text) => text !== '')
          .join(' '),
      ),
    )
    .filter((cells) => cells.length > 0);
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
  const formats = await numberFormatsOf(load, workbook);
  const out = newDocument();
  for (const sheet of descendants(workbook, 'sheet')) {
    const name = sheet.attrs.get('name') ?? '';
    const relation = relations.find((rel) => rel.id === sheet.attrs.get('r:id'));
    if (!relation) throw new Error(`Not an xlsx file: sheet ${name} has no relationship`);
    addSheet(out, name, sheetRows(await requirePart(load, relation.part, 'xlsx'), strings, formats));
  }
  return out;
}

/**
 * The rows of a worksheet that hold a value. Cells are placed by their reference. Only the cells with text are kept, so a
 * styled cell with no value takes no column. A value far to the right still sets the width of its table (see markdownTable).
 */
function sheetRows(sheet: XmlElement, strings: string[], formats: NumberFormats): string[][] {
  const rows: string[][] = [];
  for (const row of descendants(sheet, 'row')) {
    const cells: string[] = [];
    let next = 0;
    for (const cell of elements(row, 'c')) {
      const ref = cell.attrs.get('r');
      const column = ref === undefined ? next : columnIndex(ref);
      const text = cellText(cell, strings, formats);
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

/**
 * The value of a cell: a shared string, an inline string, the cached value of a formula, or a number. A number whose
 * cell style shows a date or a time is written as ISO 8601.
 */
function cellText(cell: XmlElement, strings: string[], formats: NumberFormats): string {
  const type = cell.attrs.get('t');
  if (type === 'inlineStr') {
    const inline = elements(cell, 'is')[0];
    return inline ? sharedStringText(inline) : '';
  }
  const value = elements(cell, 'v')[0];
  const text = value ? plainText(value) : '';
  if (type === 's') return strings[Number(text)] ?? '';
  if (type !== undefined && type !== 'n') return text;
  const style = cell.attrs.get('s');
  const shape = style === undefined ? undefined : formats.shapes[Number(style)];
  return dateText(text, shape, formats.date1904);
}

/** The text of a shared or inline string: its text runs. A phonetic run is not part of the string. */
function sharedStringText(si: XmlElement): string {
  return textOf(si, 't', PHONETIC_RUNS);
}

/** The date and time shapes of the cell styles of a workbook, and its date system (workbookPr date1904). */
async function numberFormatsOf(load: PartLoader, workbook: XmlElement): Promise<NumberFormats> {
  const styles = await load('xl/styles.xml');
  // Only the formats of the style sheet count: a number format of dxfs (conditional formatting) does not change a cell.
  const custom = new Map<number, string>();
  for (const list of styles ? elements(styles, 'numFmts') : []) {
    for (const format of descendants(list, 'numFmt')) {
      const code = format.attrs.get('formatCode') ?? '';
      custom.set(Number(format.attrs.get('numFmtId')), code.length > MAX_FORMAT_CODE_CHARS ? '' : code);
    }
  }
  const xfs = styles ? elements(styles, 'cellXfs').flatMap((list) => elements(list, 'xf')) : [];
  // The shape of a format is read once per format id, not once per cell style that uses it.
  const shapeById = new Map<number, DateShape | undefined>();
  const shapes = xfs.map((xf) => {
    const id = Number(xf.attrs.get('numFmtId') ?? 0);
    if (!shapeById.has(id)) {
      if (VALUE_DECIDED_IDS.has(id) && !custom.has(id)) {
        shapeById.set(id, VALUE_DECIDED_SHAPE);
      } else {
        const code = custom.get(id) ?? builtinFormat(id);
        shapeById.set(id, code === undefined ? undefined : dateShape(code));
      }
    }
    return shapeById.get(id);
  });
  const date1904 = descendants(workbook, 'workbookPr')[0]?.attrs.get('date1904');
  return { shapes, date1904: date1904 === '1' || date1904 === 'true' };
}

/**
 * The built-in number formats that show a date or a time, by id, where the code is known. Ids 32 and 33 are times in every
 * locale. The CJK ids 34, 35, 55 and 56 are not here: they are read by value (VALUE_DECIDED_IDS).
 */
const BUILTIN_TIMES: ReadonlyMap<number, string> = new Map([
  [14, 'm/d/yyyy'],
  [15, 'd-mmm-yy'],
  [16, 'd-mmm'],
  [17, 'mmm-yy'],
  [18, 'h:mm AM/PM'],
  [19, 'h:mm:ss AM/PM'],
  [20, 'h:mm'],
  [21, 'h:mm:ss'],
  [22, 'm/d/yyyy h:mm'],
  [32, 'h:mm'],
  [33, 'h:mm:ss'],
  [45, 'mm:ss'],
  [46, '[h]:mm:ss'],
  [47, 'mmss.0'],
]);

/**
 * The format code of a built-in number format id, when it shows a date or a time. The CJK ids 27 to 36 and 50 to 58 are
 * dates, except those of VALUE_DECIDED_IDS.
 */
function builtinFormat(id: number): string | undefined {
  const time = BUILTIN_TIMES.get(id);
  if (time !== undefined) return time;
  if ((id >= 27 && id <= 36) || (id >= 50 && id <= 58)) return 'yyyy-mm-dd';
  return undefined;
}

/**
 * The date and time parts of a number format, or undefined for a format that shows neither. Quoted text, escaped
 * characters and colour or locale brackets are not codes; the brackets of an elapsed time ([h], [mm], [ss]) are.
 */
function dateShape(code: string): DateShape | undefined {
  const elapsed = /\[[hms]+\]/i.test(code);
  const body = code
    .replace(/"[^"]*"|\\./g, '')
    .replace(/\[[^\]]*\]/g, (bracket) => (/^\[[hms]+\]$/i.test(bracket) ? bracket : ''));
  const time = /[hs]/i.test(body);
  const date = /[yd]/i.test(body) || (!time && /m/i.test(body));
  return date || time ? { date, time, elapsed, byValue: false } : undefined;
}

/**
 * A number as ISO 8601 text, when its cell style shows a date or a time. Any other value is returned as written. The
 * 1900 system counts a day 1900-02-29 that does not exist, so from day 61 on the count starts one day later.
 */
function dateText(text: string, shape: DateShape | undefined, date1904: boolean): string {
  const serial = Number(text);
  if (shape === undefined || text.trim() === '' || !Number.isFinite(serial) || serial < 0) return text;
  if (shape.elapsed) {
    const total = Math.round(serial * SECONDS_PER_DAY);
    return clock(Math.floor(total / 3600), Math.floor(total / 60) % 60, total % 60);
  }
  let days = Math.floor(serial);
  let seconds = Math.round((serial - days) * SECONDS_PER_DAY);
  if (seconds === SECONDS_PER_DAY) {
    days += 1;
    seconds = 0;
  }
  const time = clock(Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60);
  if (shape.byValue && days === 0) return time;
  if (!shape.date) return time;
  // The 1900 system counts a day 1900-02-29 that did not exist: serial 60 is that day, which JS Date cannot name.
  let iso = '1900-02-29';
  if (date1904 || days !== 60) {
    const day = new Date(serialDayMs(days, date1904));
    const year = day.getUTCFullYear();
    if (!(year >= 1 && year <= 9999)) return text;
    iso = day.toISOString().slice(0, 10);
  }
  const withTime = shape.time && (!shape.byValue || seconds > 0);
  return withTime ? `${iso} ${time}` : iso;
}

/** The UTC milliseconds at the start of a serial day. */
function serialDayMs(days: number, date1904: boolean): number {
  if (date1904) return Date.UTC(1904, 0, 1) + days * DAY_MS;
  return (days < 61 ? Date.UTC(1899, 11, 31) : Date.UTC(1899, 11, 30)) + days * DAY_MS;
}

function clock(hours: number, minutes: number, seconds: number): string {
  return [hours, minutes, seconds].map((part) => String(part).padStart(2, '0')).join(':');
}

// ---------------------------------------------------------------------------
// pptx: the slides in presentation order, each as a section with its text and its notes.
// ---------------------------------------------------------------------------

async function readPptx(load: PartLoader): Promise<Document> {
  const presentationPart = 'ppt/presentation.xml';
  const presentation = await requirePart(load, presentationPart, 'pptx');
  const relations = await relationshipsOf(load, presentationPart);
  // The slide list is a direct child of the presentation. A section list (p14:sectionLst) names the same slides again.
  const slideIds = elements(presentation, 'sldIdLst').flatMap((list) => elements(list, 'sldId'));
  const slideParts = slideIds.map((slideId) => {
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
