/**
 * Text of the Office Open XML packages docx, xlsx and pptx, for document_read. A package is a zip: its parts are read
 * through the zip reader of archive-reader.ts, which checks the entry count and the declared sizes, and each part is
 * parsed by the small XML reader below. No XML library is used: the parts need only elements, attributes and text.
 *
 * Element names are compared without their namespace prefix (w:p is p). Attribute names are compared as written
 * (r:id, w:val).
 */
import { MAX_ENTRY_BYTES, type OpenArchive } from '../archive-reader.js';

/** The parts read from one package, in total, before the read is refused. */
const MAX_DOCUMENT_BYTES = 64 * 1024 * 1024;
/** The deepest element nesting of a part. The parts of the packages nest far less. */
const MAX_XML_DEPTH = 256;
/** The most elements one package may hold in all its parts together. A worksheet of about a million cells is well inside it. */
export const MAX_DOCUMENT_ELEMENTS = 2_000_000;
/** The elements a package may still hold: every part of the package draws on the same count. */
export interface ElementBudget {
  remaining: number;
}
/** The most columns of a worksheet (column XFD). */
const MAX_COLUMNS = 16384;
/** The line that ends a read stopped by the output limit. Its bytes are kept back from the limit, so it always fits. */
const CUT_NOTE = '[The text is cut at the output limit: the rest of the document is not read.]';
/** The most characters of a number format code. Excel refuses a longer code, so a longer one shows no date. */
const MAX_FORMAT_CODE_CHARS = 255;
const SECONDS_PER_DAY = 86_400;
const DAY_MS = 86_400_000;
/** Control characters other than tab, line feed and carriage return. A numeric reference may name one (&#27;). */
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

export type OoxmlKind = 'docx' | 'xlsx' | 'pptx';

interface XmlElement {
  name: string;
  attrs: Map<string, string>;
  children: Array<XmlElement | string>;
}

type PartLoader = (name: string) => Promise<XmlElement | undefined>;

interface Relationship {
  id: string;
  type: string;
  part: string;
}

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

const NO_NAMES: ReadonlySet<string> = new Set<string>();
const PHONETIC_RUNS: ReadonlySet<string> = new Set(['rPh']);
const FIELDS: ReadonlySet<string> = new Set(['fld']);
/**
 * The CJK ids that are a date in one locale and a time in another (ECMA-376 18.8.30). They are read by value: a value under
 * one day is a time, a larger value is a date, and the date shows a time only when the value has a fraction.
 */
const VALUE_DECIDED_IDS: ReadonlySet<number> = new Set([34, 35, 55, 56]);
const VALUE_DECIDED_SHAPE: DateShape = { date: true, time: true, elapsed: false, byValue: true };

/**
 * The text of one package, built section by section. A section is kept only while the limit holds: the first one that
 * does not fit ends the read, and the text then ends with CUT_NOTE.
 */
class Output {
  private readonly sections: string[] = [];
  private readonly limit: number;
  private used = 0;
  private cut = false;

  constructor(limit: number) {
    this.limit = limit;
  }

  /** True once the read has stopped: no further section is read. */
  get done(): boolean {
    return this.cut;
  }

  /** The bytes one section may take: what the limit leaves, less the separator that follows a section. */
  room(): number {
    return this.limit - this.used - 2;
  }

  /** Adds a section without its control characters. An empty section is skipped; one that does not fit ends the read. */
  add(section: string): void {
    if (this.cut) return;
    const clean = section.replace(CONTROL_CHARS, '');
    if (clean === '') return;
    const bytes = Buffer.byteLength(clean);
    if (bytes > this.room()) {
      this.cut = true;
      return;
    }
    this.sections.push(clean);
    this.used += bytes + 2;
  }

  /** Ends the read, because a part of a section was left out. */
  stop(): void {
    this.cut = true;
  }

  text(): string {
    return this.cut ? [...this.sections, CUT_NOTE].join('\n\n') : this.sections.join('\n\n');
  }
}

/**
 * The rows of one Markdown table, taken whole and only while the table fits the room given to it. A table is padded to its
 * widest row, so a row costs the width of the whole table, and the cost is counted in the bytes of the rendered table.
 */
class TableRows {
  private readonly rows: string[][] = [];
  private readonly room: number;
  private textBytes = 0;
  private width = 0;

  constructor(room: number) {
    this.room = room;
  }

  get count(): number {
    return this.rows.length;
  }

  /** Whether one more row, of `bytes` of escaped cell text in `columns` cells, keeps the table within the room. */
  fits(bytes: number, columns: number): boolean {
    return tableBytes(this.rows.length + 1, this.textBytes + bytes, Math.max(this.width, columns)) <= this.room;
  }

  /** Takes a row that `fits` has accepted: its cells, and the bytes of their escaped text. */
  take(cells: string[], bytes: number): void {
    this.rows.push(cells);
    this.textBytes += bytes;
    this.width = Math.max(this.width, cells.length);
  }

  markdown(): string {
    return markdownTable(this.rows);
  }
}

/**
 * The bytes of a Markdown table of `rows` rows, `width` columns and `textBytes` of escaped cell text in all. A line has its
 * cells, a separator between each pair of them and a bar at each end; the divider is one line of six bytes per column. A
 * break follows each line but the last.
 */
function tableBytes(rows: number, textBytes: number, width: number): number {
  return textBytes + rows * (3 * width + 2) + 6 * width + 1;
}

/** The text without control characters other than tab, line feed and carriage return. */
export function withoutControls(text: string): string {
  return text.replace(CONTROL_CHARS, '');
}

/**
 * The text of a package, as Markdown, cut at `maxBytes`. The package must be a zip, opened by the caller. Its parts hold at most
 * `elementLimit` elements in all, and a part past that is refused as too large.
 */
export async function readOoxml(
  archive: OpenArchive,
  kind: OoxmlKind,
  maxBytes: number,
  elementLimit: number = MAX_DOCUMENT_ELEMENTS,
): Promise<string> {
  let total = 0;
  const budget: ElementBudget = { remaining: elementLimit };
  const load: PartLoader = async (name) => {
    const entry = archive.entries.get(name);
    if (!entry) return undefined;
    if (entry.size > MAX_ENTRY_BYTES) {
      throw new Error(`entry too large: ${name} declares ${entry.size} bytes (limit ${MAX_ENTRY_BYTES})`);
    }
    total += entry.size;
    if (total > MAX_DOCUMENT_BYTES) {
      throw new Error(`document too large: its parts exceed ${MAX_DOCUMENT_BYTES} bytes`);
    }
    const root = elements(parseXml(Buffer.from(await entry.read()).toString('utf8'), name, budget))[0];
    if (!root) throw malformedXml(name);
    return root;
  };
  const readers: Record<OoxmlKind, (load: PartLoader, out: Output) => Promise<void>> = {
    docx: readDocx,
    xlsx: readXlsx,
    pptx: readPptx,
  };
  const out = new Output(maxBytes - Buffer.byteLength(CUT_NOTE) - 2);
  await readers[kind](load, out);
  return out.text();
}

// ---------------------------------------------------------------------------
// docx: word/document.xml. Headings Heading1 to Heading6 become # to ######, tables become Markdown tables.
// ---------------------------------------------------------------------------

async function readDocx(load: PartLoader, out: Output): Promise<void> {
  const doc = await requirePart(load, 'word/document.xml', 'docx');
  const body = descendants(doc, 'body')[0];
  if (!body) throw new Error('Not a docx file: word/document.xml has no body');
  // Heading names are optional: a styles part that does not parse leaves the headings unnamed, and the document is still read.
  const styles = await load('word/styles.xml').catch((error: unknown) => {
    if (error instanceof MalformedXml) return undefined;
    throw error;
  });
  docxBlocks(body, headingLevels(styles), out);
}

/** The paragraphs and tables of a body, in order. Content controls wrap their content, so they are entered. */
function docxBlocks(container: XmlElement, headings: ReadonlyMap<string, number>, out: Output): void {
  for (const child of elements(container)) {
    if (out.done) return;
    if (child.name === 'p') out.add(paragraphMarkdown(child, headings));
    else if (child.name === 'tbl') docxTable(child, out);
    else if (child.name === 'sdt' || child.name === 'sdtContent' || child.name === 'customXml') {
      docxBlocks(child, headings, out);
    } else if (child.name === 'AlternateContent') {
      const branch = chosenBranch(child);
      if (branch) docxBlocks(branch, headings, out);
    }
  }
}

/** The elements of a tracked change that are not accepted text: a move keeps its source in w:moveFrom, and a deletion is w:del. */
const NOT_ACCEPTED: ReadonlySet<string> = new Set(['moveFrom', 'del']);
/** The English id that Word and LibreOffice give the built-in heading styles, used when styles.xml does not name the style. */
const ENGLISH_HEADING_ID = /^Heading([1-6])$/;

function paragraphMarkdown(p: XmlElement, headings: ReadonlyMap<string, number>): string {
  const text = textOf(p, 't', NOT_ACCEPTED).trim();
  if (text === '') return '';
  const style = descendants(p, 'pStyle')[0]?.attrs.get('w:val') ?? '';
  const english = ENGLISH_HEADING_ID.exec(style);
  const level = headings.get(style) ?? (english ? Number(english[1]) : outlineLevelOf(p));
  return level ? `${'#'.repeat(level)} ${text}` : text;
}

/**
 * The heading level of each paragraph style, by style id. Word keeps the English name of a built-in style (`heading 1`) in every
 * language, so the name finds the level of a German `berschrift1` or a Polish `Nagwek1`. Other styles use their outline level.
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

/**
 * A table of a docx, written row by row: whole rows only, within the room the output has left. The read stops at the first
 * row that does not fit, so the padded table is never built in full.
 */
function docxTable(tbl: XmlElement, out: Output): void {
  const table = new TableRows(out.room());
  let complete = true;
  for (const tr of wrappedElements(tbl, 'tr')) {
    const cells = wrappedElements(tr, 'tc').map((tc) =>
      descendants(tc, 'p')
        .map((p) => textOf(p, 't', NOT_ACCEPTED).trim())
        .filter((text) => text !== '')
        .join(' '),
    );
    if (cells.length === 0) continue;
    const bytes = cells.reduce((sum, cell) => sum + Buffer.byteLength(escapeCell(cell)), 0);
    if (!table.fits(bytes, cells.length)) {
      complete = false;
      break;
    }
    table.take(cells, bytes);
  }
  if (table.count > 0) out.add(table.markdown());
  if (!complete) out.stop();
}

// ---------------------------------------------------------------------------
// xlsx: every sheet of the workbook, in workbook order, as a table under its name.
// ---------------------------------------------------------------------------

async function readXlsx(load: PartLoader, out: Output): Promise<void> {
  const workbookPart = 'xl/workbook.xml';
  const workbook = await requirePart(load, workbookPart, 'xlsx');
  const relations = await relationshipsOf(load, workbookPart);
  const sharedRoot = await load('xl/sharedStrings.xml');
  // Each shared string is cleaned once, here: one string is the text of many cells.
  const strings = sharedRoot ? descendants(sharedRoot, 'si').map((si) => withoutControls(sharedStringText(si))) : [];
  const formats = await numberFormatsOf(load, workbook);
  for (const sheet of descendants(workbook, 'sheet')) {
    if (out.done) return;
    const name = sheet.attrs.get('name') ?? '';
    const relation = relations.find((rel) => rel.id === sheet.attrs.get('r:id'));
    if (!relation) throw new Error(`Not an xlsx file: sheet ${name} has no relationship`);
    const heading = `## ${withoutControls(name)}`;
    const table = new TableRows(out.room() - Buffer.byteLength(heading) - 2);
    const complete = sheetRows(await requirePart(load, relation.part, 'xlsx'), strings, formats, table);
    const body = table.count > 0 ? table.markdown() : complete ? '(empty sheet)' : '';
    out.add(body === '' ? heading : `${heading}\n\n${body}`);
    if (!complete) out.stop();
  }
}

/**
 * Takes the rows of a worksheet into `table`. Cells are placed by their reference, and gaps are empty cells. A row with a
 * value is taken whole. Returns false at the first such row that does not fit: the rest of the sheet is then left out.
 */
function sheetRows(sheet: XmlElement, strings: string[], formats: NumberFormats, table: TableRows): boolean {
  for (const row of descendants(sheet, 'row')) {
    const placed = new Map<number, string>();
    let rowWidth = 0;
    let rowBytes = 0;
    for (const cell of elements(row, 'c')) {
      const ref = cell.attrs.get('r');
      const column = ref === undefined ? rowWidth : columnIndex(ref);
      const text = cellText(cell, strings, formats);
      // Every cell counts, also one that repeats a column: a long text shared by many cells stops the read at its first cell.
      rowBytes += Buffer.byteLength(escapeCell(text));
      placed.set(column, text);
      rowWidth = Math.max(rowWidth, column + 1);
      // One shared string can be the text of many cells, so the read stops at the first value that cannot fit.
      if (text !== '' && !table.fits(rowBytes, rowWidth)) return false;
    }
    if (![...placed.values()].some((text) => text !== '')) continue;
    if (!table.fits(rowBytes, rowWidth)) return false;
    table.take(
      Array.from({ length: rowWidth }, (_, index) => placed.get(index) ?? ''),
      rowBytes,
    );
  }
  return true;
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
    return inline ? withoutControls(sharedStringText(inline)) : '';
  }
  const value = elements(cell, 'v')[0];
  const text = value ? plainText(value) : '';
  // A shared string is already without control characters: readXlsx cleans each one once.
  if (type === 's') return strings[Number(text)] ?? '';
  if (type !== undefined && type !== 'n') return withoutControls(text);
  const style = cell.attrs.get('s');
  const shape = style === undefined ? undefined : formats.shapes[Number(style)];
  return withoutControls(dateText(text, shape, formats.date1904));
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

async function readPptx(load: PartLoader, out: Output): Promise<void> {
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
  for (const [index, part] of slideParts.entries()) {
    if (out.done) return;
    const slide = await requirePart(load, part, 'pptx');
    const notes = await notesText(load, part);
    const body = paragraphTexts(slide).join('\n');
    out.add(
      [`## Slide ${index + 1}`, body, notes === '' ? '' : `Notes:\n${notes}`].filter((block) => block !== '').join('\n\n'),
    );
  }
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

// ---------------------------------------------------------------------------
// Parts and relationships
// ---------------------------------------------------------------------------

async function requirePart(load: PartLoader, name: string, kind: OoxmlKind): Promise<XmlElement> {
  const part = await load(name);
  if (!part) throw new Error(`Not a ${kind} file: ${name} is missing`);
  return part;
}

/** The relationships of a part, read from its _rels part. A part without one has none. External targets are left out. */
async function relationshipsOf(load: PartLoader, source: string): Promise<Relationship[]> {
  const slash = source.lastIndexOf('/');
  const rels = await load(`${source.slice(0, slash + 1)}_rels/${source.slice(slash + 1)}.rels`);
  if (!rels) return [];
  return descendants(rels, 'Relationship')
    .filter((rel) => rel.attrs.get('TargetMode') !== 'External')
    .map((rel) => ({
      id: rel.attrs.get('Id') ?? '',
      type: rel.attrs.get('Type') ?? '',
      part: resolvePart(source, rel.attrs.get('Target') ?? ''),
    }));
}

/**
 * The part a relationship target names, relative to the part that holds the relationship. A target that climbs above
 * the package root names no part, and the empty name is then reported as missing.
 */
function resolvePart(source: string, target: string): string {
  if (target.startsWith('/')) return target.slice(1);
  const segments: string[] = [];
  for (const segment of `${source.slice(0, source.lastIndexOf('/') + 1)}${target}`.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment !== '..') {
      segments.push(segment);
    } else if (segments.length === 0) {
      return '';
    } else {
      segments.pop();
    }
  }
  return segments.join('/');
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

/** A Markdown table. The first row is the header, and every row is padded to the widest one. */
function markdownTable(rows: string[][]): string {
  const width = rows.reduce((max, row) => Math.max(max, row.length), 0);
  if (width === 0) return '';
  const line = (cells: string[]): string =>
    `| ${Array.from({ length: width }, (_, index) => escapeCell(cells[index] ?? '')).join(' | ')} |`;
  const [header, ...body] = rows;
  const divider = `| ${Array.from({ length: width }, () => '---').join(' | ')} |`;
  return [line(header), divider, ...body.map(line)].join('\n');
}

/** A cell as Markdown: without control characters, on one line, with its pipes escaped. */
function escapeCell(text: string): string {
  return withoutControls(text).replace(/\r\n|\r|\n/g, ' ').replace(/\t/g, ' ').replace(/\|/g, '\\|');
}

// ---------------------------------------------------------------------------
// XML tree
// ---------------------------------------------------------------------------

/** A part that does not parse. The document reader may skip an optional part of this kind. */
class MalformedXml extends Error {}

function malformedXml(part: string): Error {
  return new MalformedXml(`Malformed XML in ${part}`);
}

/**
 * Parses a part into a tree under a root with an empty name. Comments, processing instructions and declarations are
 * dropped. A closing tag must match the open element, and every element must close before the end of the part.
 * The token pattern is sticky: each token must start where the previous one ended. A name never starts with '<', '!' or
 * '?', so an unclosed comment, CDATA section or processing instruction is refused at its first character, and the scan
 * stays linear. Each element is taken from `budget`; the element that finds it empty is refused as too large.
 */
export function parseXml(
  xml: string,
  part: string,
  budget: ElementBudget = { remaining: MAX_DOCUMENT_ELEMENTS },
): XmlElement {
  const token =
    /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<!(?!--|\[CDATA\[)[^>]*>|<(\/?)([^\s\/<>!?][^\s\/<>]*)((?:\s+[^\s=\/<>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/y;
  const root: XmlElement = { name: '', attrs: new Map(), children: [] };
  const open: XmlElement[] = [root];
  let position = 0;
  for (let match = token.exec(xml); match !== null; match = token.exec(xml)) {
    position = token.lastIndex;
    const [, cdata, closing, qname, attrs, selfClosing, text] = match;
    const parent = open[open.length - 1];
    if (text !== undefined) {
      parent.children.push(decodeEntities(text));
    } else if (cdata !== undefined) {
      parent.children.push(cdata);
    } else if (qname !== undefined) {
      const name = localName(qname);
      if (closing) {
        if (open.length === 1 || parent.name !== name) throw malformedXml(part);
        open.pop();
      } else {
        if (open.length > MAX_XML_DEPTH) throw malformedXml(part);
        if (budget.remaining <= 0) throw new Error(`document too large: ${part} is past the element budget of the package`);
        budget.remaining--;
        const element: XmlElement = { name, attrs: parseAttributes(attrs), children: [] };
        parent.children.push(element);
        if (!selfClosing) open.push(element);
      }
    }
  }
  if (position !== xml.length || open.length !== 1) throw malformedXml(part);
  return root;
}

function localName(qname: string): string {
  const colon = qname.indexOf(':');
  return colon < 0 ? qname : qname.slice(colon + 1);
}

function parseAttributes(text: string): Map<string, string> {
  const attrs = new Map<string, string>();
  for (const match of text.matchAll(/([^\s=\/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    attrs.set(match[1], decodeEntities(match[2] ?? match[3] ?? ''));
  }
  return attrs;
}

const NAMED_ENTITIES: ReadonlyMap<string, string> = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
]);

/** Decodes the five named entities and numeric character references. Any other reference is kept as written. */
function decodeEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z]+);/g, (whole: string, body: string) => {
    if (body.startsWith('#')) {
      const code = body[1] === 'x' ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      const valid = !Number.isNaN(code) && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
      return valid ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES.get(body) ?? whole;
  });
}

/** The direct children of `el` that are elements, optionally only those named `name`. */
function elements(el: XmlElement, name?: string): XmlElement[] {
  const found: XmlElement[] = [];
  for (const child of el.children) {
    if (typeof child !== 'string' && (name === undefined || child.name === name)) found.push(child);
  }
  return found;
}

/** The elements named `name` among the children of `el`, and among those that content controls (sdt, sdtContent) wrap. */
function wrappedElements(el: XmlElement, name: string): XmlElement[] {
  const found: XmlElement[] = [];
  const visit = (node: XmlElement): void => {
    for (const child of elements(node)) {
      if (child.name === name) found.push(child);
      else if (child.name === 'sdt' || child.name === 'sdtContent') visit(child);
    }
  };
  visit(el);
  return found;
}

/**
 * The branch of an mc:AlternateContent that is read: the first Choice, or else the Fallback. The other branch repeats the
 * same content for a reader that does not know the Choice, so it is not read.
 */
function chosenBranch(alternate: XmlElement): XmlElement | undefined {
  return elements(alternate, 'Choice')[0] ?? elements(alternate, 'Fallback')[0];
}

/** Every element named `name` under `el`, in document order. */
function descendants(el: XmlElement, name: string): XmlElement[] {
  const found: XmlElement[] = [];
  const visit = (node: XmlElement): void => {
    for (const child of elements(node)) {
      if (child.name === 'AlternateContent') {
        const branch = chosenBranch(child);
        if (branch) visit(branch);
        continue;
      }
      if (child.name === name) found.push(child);
      visit(child);
    }
  };
  visit(el);
  return found;
}

/** All character data under `el`, in order. */
function plainText(el: XmlElement): string {
  return el.children.map((child) => (typeof child === 'string' ? child : plainText(child))).join('');
}

/**
 * The character data of the elements named `textName` under `el`, in order. A tab element is a tab, and a break or a
 * carriage return is a line break. Paragraph properties (pPr) hold tab stops, not text, and are left out with the elements
 * named in `skip`. Of an AlternateContent only one branch is read: see alternateText.
 */
function textOf(el: XmlElement, textName: string, skip: ReadonlySet<string> = NO_NAMES): string {
  let text = '';
  for (const child of el.children) {
    if (typeof child === 'string') continue;
    if (child.name === textName) text += plainText(child);
    else if (child.name === 'tab') text += '\t';
    else if (child.name === 'br' || child.name === 'cr') text += '\n';
    else if (child.name === 'AlternateContent') text += alternateText(child, textName, skip);
    else if (child.name !== 'pPr' && !skip.has(child.name)) text += textOf(child, textName, skip);
  }
  return text;
}

/**
 * The text of an mc:AlternateContent: the first Choice that has text, else the Fallback. A Choice for a newer format can hold
 * no text of its own, as an emoji is written in its Fallback, so the Fallback then carries it.
 */
function alternateText(alternate: XmlElement, textName: string, skip: ReadonlySet<string>): string {
  for (const choice of elements(alternate, 'Choice')) {
    const text = textOf(choice, textName, skip);
    if (text !== '') return text;
  }
  const fallback = elements(alternate, 'Fallback')[0];
  return fallback ? textOf(fallback, textName, skip) : '';
}
