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
/** The most columns of a worksheet (column XFD). */
const MAX_COLUMNS = 16384;
/** The line that ends a read stopped by the output limit. Its bytes are kept back from the limit, so it always fits. */
const CUT_NOTE = '[The text is cut at the output limit: the rest of the document is not read.]';
/** A lower bound of the bytes one cell of a Markdown table takes: its separator. */
const GRID_CELL_BYTES = 3;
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

  /** Whether `bytes` more text fit under the limit. */
  fits(bytes: number): boolean {
    return this.used + bytes <= this.limit;
  }

  /** Adds a section without its control characters. An empty section is skipped; one that does not fit ends the read. */
  add(section: string): void {
    if (this.cut) return;
    const clean = section.replace(CONTROL_CHARS, '');
    if (clean === '') return;
    const bytes = Buffer.byteLength(clean) + 2;
    if (!this.fits(bytes)) {
      this.cut = true;
      return;
    }
    this.sections.push(clean);
    this.used += bytes;
  }

  /** Ends the read, because a part of a section was left out. */
  stop(): void {
    this.cut = true;
  }

  text(): string {
    return this.cut ? [...this.sections, CUT_NOTE].join('\n\n') : this.sections.join('\n\n');
  }
}

/** The text without control characters other than tab, line feed and carriage return. */
export function withoutControls(text: string): string {
  return text.replace(CONTROL_CHARS, '');
}

/** The text of a package, as Markdown, cut at `maxBytes`. The package must be a zip, opened by the caller. */
export async function readOoxml(archive: OpenArchive, kind: OoxmlKind, maxBytes: number): Promise<string> {
  let total = 0;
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
    const root = elements(parseXml(Buffer.from(await entry.read()).toString('utf8'), name))[0];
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
  docxBlocks(body, out);
}

/** The paragraphs and tables of a body, in order. Content controls wrap their content, so they are entered. */
function docxBlocks(container: XmlElement, out: Output): void {
  for (const child of elements(container)) {
    if (out.done) return;
    if (child.name === 'p') out.add(paragraphMarkdown(child));
    else if (child.name === 'tbl') out.add(tableMarkdown(child));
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
  const rows = wrappedElements(tbl, 'tr').map((tr) =>
    wrappedElements(tr, 'tc').map((tc) =>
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

async function readXlsx(load: PartLoader, out: Output): Promise<void> {
  const workbookPart = 'xl/workbook.xml';
  const workbook = await requirePart(load, workbookPart, 'xlsx');
  const relations = await relationshipsOf(load, workbookPart);
  const sharedRoot = await load('xl/sharedStrings.xml');
  const strings = sharedRoot ? descendants(sharedRoot, 'si').map((si) => sharedStringText(si)) : [];
  const formats = await numberFormatsOf(load, workbook);
  for (const sheet of descendants(workbook, 'sheet')) {
    if (out.done) return;
    const name = sheet.attrs.get('name') ?? '';
    const relation = relations.find((rel) => rel.id === sheet.attrs.get('r:id'));
    if (!relation) throw new Error(`Not an xlsx file: sheet ${name} has no relationship`);
    const { rows, complete } = sheetRows(await requirePart(load, relation.part, 'xlsx'), strings, formats, out);
    if (complete || rows.length > 0) {
      out.add(`## ${name}\n\n${rows.length === 0 ? '(empty sheet)' : markdownTable(rows)}`);
    }
    if (!complete) out.stop();
  }
}

/**
 * The rows of a worksheet that hold a value. Cells are placed by their reference, and gaps are empty cells. The table is
 * padded to its widest row, so a row costs the width of the whole table. A row is taken only while the text read so far,
 * with the padded table, fits in the output: the sheet stops at the first row that does not.
 */
function sheetRows(
  sheet: XmlElement,
  strings: string[],
  formats: NumberFormats,
  out: Output,
): { rows: string[][]; complete: boolean } {
  const rows: string[][] = [];
  let width = 0;
  let textBytes = 0;
  for (const row of descendants(sheet, 'row')) {
    const placed = new Map<number, string>();
    let rowWidth = 0;
    let rowBytes = 0;
    for (const cell of elements(row, 'c')) {
      const ref = cell.attrs.get('r');
      const column = ref === undefined ? rowWidth : columnIndex(ref);
      const text = cellText(cell, strings, formats);
      // One shared string can be the text of many cells, so the text is counted cell by cell and the read stops early.
      rowBytes += Buffer.byteLength(text);
      if (!out.fits(textBytes + rowBytes)) return { rows, complete: false };
      placed.set(column, text);
      rowWidth = Math.max(rowWidth, column + 1);
    }
    if (![...placed.values()].some((text) => text !== '')) continue;
    const newWidth = Math.max(width, rowWidth);
    if (!out.fits(textBytes + rowBytes + (rows.length + 1) * newWidth * GRID_CELL_BYTES)) {
      return { rows, complete: false };
    }
    width = newWidth;
    textBytes += rowBytes;
    rows.push(Array.from({ length: rowWidth }, (_, index) => placed.get(index) ?? ''));
  }
  return { rows, complete: true };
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
  return dateText(text, style === undefined ? undefined : formats.shapes[Number(style)], formats.date1904);
}

/** The text of a shared or inline string: its text runs. A phonetic run is not part of the string. */
function sharedStringText(si: XmlElement): string {
  return textOf(si, 't', PHONETIC_RUNS);
}

/** The date and time shapes of the cell styles of a workbook, and its date system (workbookPr date1904). */
async function numberFormatsOf(load: PartLoader, workbook: XmlElement): Promise<NumberFormats> {
  const styles = await load('xl/styles.xml');
  const custom = new Map<number, string>();
  for (const format of styles ? descendants(styles, 'numFmt') : []) {
    custom.set(Number(format.attrs.get('numFmtId')), format.attrs.get('formatCode') ?? '');
  }
  const xfs = styles ? descendants(styles, 'cellXfs').flatMap((list) => elements(list, 'xf')) : [];
  const shapes = xfs.map((xf) => {
    const id = Number(xf.attrs.get('numFmtId') ?? 0);
    const code = custom.get(id) ?? builtinFormat(id);
    return code === undefined ? undefined : dateShape(code);
  });
  const date1904 = descendants(workbook, 'workbookPr')[0]?.attrs.get('date1904');
  return { shapes, date1904: date1904 === '1' || date1904 === 'true' };
}

/** The built-in number formats that show a date or a time, by id. The CJK date ids (27 to 36, 50 to 58) are dates. */
const BUILTIN_TIME_FORMATS: ReadonlyMap<number, string> = new Map([
  [14, 'm/d/yyyy'],
  [15, 'd-mmm-yy'],
  [16, 'd-mmm'],
  [17, 'mmm-yy'],
  [18, 'h:mm AM/PM'],
  [19, 'h:mm:ss AM/PM'],
  [20, 'h:mm'],
  [21, 'h:mm:ss'],
  [22, 'm/d/yyyy h:mm'],
  [45, 'mm:ss'],
  [46, '[h]:mm:ss'],
  [47, 'mmss.0'],
]);

/** The format code of a built-in number format id, when it shows a date or a time. */
function builtinFormat(id: number): string | undefined {
  if ((id >= 27 && id <= 36) || (id >= 50 && id <= 58)) return 'yyyy-mm-dd';
  return BUILTIN_TIME_FORMATS.get(id);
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
  return date || time ? { date, time, elapsed } : undefined;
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
  if (!shape.date) return time;
  const day = new Date(serialDayMs(days, date1904));
  const year = day.getUTCFullYear();
  if (!(year >= 1 && year <= 9999)) return text;
  const iso = day.toISOString().slice(0, 10);
  return shape.time ? `${iso} ${time}` : iso;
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

function escapeCell(text: string): string {
  return text.replace(/\r\n|\r|\n/g, ' ').replace(/\t/g, ' ').replace(/\|/g, '\\|');
}

// ---------------------------------------------------------------------------
// XML tree
// ---------------------------------------------------------------------------

function malformedXml(part: string): Error {
  return new Error(`Malformed XML in ${part}`);
}

/**
 * Parses a part into a tree under a root with an empty name. Comments, processing instructions and declarations are
 * dropped. A closing tag must match the open element, and every element must close before the end of the part.
 * The token pattern is sticky: each token must start where the previous one ended, so the scan is linear, and a name
 * never takes a '<', so a run of '<' is refused at its first character.
 */
function parseXml(xml: string, part: string): XmlElement {
  const token =
    /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<![^>]*>|<(\/?)([^\s\/<>]+)((?:\s+[^\s=\/<>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/y;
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
 * named in `skip`. Of an AlternateContent only the chosen branch is read.
 */
function textOf(el: XmlElement, textName: string, skip: ReadonlySet<string> = NO_NAMES): string {
  let text = '';
  for (const child of el.children) {
    if (typeof child === 'string') continue;
    if (child.name === textName) text += plainText(child);
    else if (child.name === 'tab') text += '\t';
    else if (child.name === 'br' || child.name === 'cr') text += '\n';
    else if (child.name === 'AlternateContent') {
      const branch = chosenBranch(child);
      if (branch) text += textOf(branch, textName, skip);
    } else if (child.name !== 'pPr' && !skip.has(child.name)) text += textOf(child, textName, skip);
  }
  return text;
}
