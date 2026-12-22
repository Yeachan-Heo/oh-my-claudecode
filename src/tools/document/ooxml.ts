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
/** The most elements one part may hold. Nesting depth does not bound this: empty elements add no depth. */
export const MAX_XML_ELEMENTS = 1_000_000;
/** The most columns of a worksheet (column XFD). */
const MAX_COLUMNS = 16384;
/** The Markdown of one table is built up to this many bytes. The tool keeps 32 KB of the whole text, so no more is ever shown. */
const MAX_TABLE_BYTES = 64 * 1024;
/** The English id that Word and LibreOffice give the built-in heading styles, used when styles.xml is not there. */
const ENGLISH_HEADING_ID = /^Heading([1-6])$/;

/** The cells of a table row by 0-based column. A column without a cell is empty. */
type Row = Map<number, string>;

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

const NO_NAMES: ReadonlySet<string> = new Set<string>();
const PHONETIC_RUNS: ReadonlySet<string> = new Set(['rPh']);
const FIELDS: ReadonlySet<string> = new Set(['fld']);
/**
 * The elements of a tracked change that are not accepted text: a move keeps its source in w:moveFrom, and a deletion is w:del.
 * Only the text that stays is read, so a moved text appears once and a deleted hyphen or tab adds nothing.
 */
const NOT_ACCEPTED: ReadonlySet<string> = new Set(['moveFrom', 'del']);
/** The body-level wrappers whose paragraphs and tables are part of the body: content controls, custom XML and alternate content. */
const DOCX_WRAPPERS: ReadonlySet<string> = new Set(['sdt', 'sdtContent', 'customXml', 'AlternateContent', 'Choice', 'Fallback']);

/** The text of a package, as Markdown. The package must be a zip, opened by the caller. */
export async function readOoxml(archive: OpenArchive, kind: OoxmlKind): Promise<string> {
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
  const readers: Record<OoxmlKind, (load: PartLoader) => Promise<string>> = {
    docx: readDocx,
    xlsx: readXlsx,
    pptx: readPptx,
  };
  return readers[kind](load);
}

// ---------------------------------------------------------------------------
// docx: word/document.xml. Headings Heading1 to Heading6 become # to ######, tables become Markdown tables.
// ---------------------------------------------------------------------------

async function readDocx(load: PartLoader): Promise<string> {
  const doc = await requirePart(load, 'word/document.xml', 'docx');
  const body = descendants(doc, 'body')[0];
  if (!body) throw new Error('Not a docx file: word/document.xml has no body');
  const headings = headingLevels(await load('word/styles.xml'));
  const blocks: string[] = [];
  docxBlocks(body, headings, blocks);
  return blocks.filter((block) => block !== '').join('\n\n');
}

/**
 * The paragraphs and tables of a body, in order. Content controls, custom XML and alternate content wrap their content, so they
 * are entered; the Fallback of an alternate content block is left out when it has a Choice.
 */
function docxBlocks(container: XmlElement, headings: ReadonlyMap<string, number>, out: string[]): void {
  for (const child of elements(container)) {
    if (child.name === 'p') out.push(paragraphMarkdown(child, headings));
    else if (child.name === 'tbl') out.push(tableMarkdown(child));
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

function tableMarkdown(tbl: XmlElement): string {
  const rows = elements(tbl, 'tr').map((tr): Row => {
    const cells: Row = new Map();
    elements(tr, 'tc').forEach((tc, column) => {
      cells.set(
        column,
        descendants(tc, 'p')
          .map((p) => textOf(p, 't', NOT_ACCEPTED).trim())
          .filter((text) => text !== '')
          .join(' '),
      );
    });
    return cells;
  });
  return markdownTable(rows);
}

// ---------------------------------------------------------------------------
// xlsx: every sheet of the workbook, in workbook order, as a table under its name.
// ---------------------------------------------------------------------------

async function readXlsx(load: PartLoader): Promise<string> {
  const workbookPart = 'xl/workbook.xml';
  const workbook = await requirePart(load, workbookPart, 'xlsx');
  const relations = await relationshipsOf(load, workbookPart);
  const sharedRoot = await load('xl/sharedStrings.xml');
  const strings = sharedRoot ? descendants(sharedRoot, 'si').map((si) => sharedStringText(si)) : [];
  const sections: string[] = [];
  for (const sheet of descendants(workbook, 'sheet')) {
    const name = sheet.attrs.get('name') ?? '';
    const relation = relations.find((rel) => rel.id === sheet.attrs.get('r:id'));
    if (!relation) throw new Error(`Not an xlsx file: sheet ${name} has no relationship`);
    const rows = sheetRows(await requirePart(load, relation.part, 'xlsx'), strings);
    sections.push(`## ${name}\n\n${rows.length === 0 ? '(empty sheet)' : markdownTable(rows)}`);
  }
  return sections.join('\n\n');
}

/**
 * The rows of a worksheet that hold a value. Cells are placed by their reference. Only the cells with text are kept, so a
 * styled cell with no value takes no column. A value far to the right still sets the width of its table (see markdownTable).
 */
function sheetRows(sheet: XmlElement, strings: string[]): Row[] {
  const rows: Row[] = [];
  for (const row of descendants(sheet, 'row')) {
    const cells: Row = new Map();
    let next = 0;
    for (const cell of elements(row, 'c')) {
      const ref = cell.attrs.get('r');
      const column = ref === undefined ? next : columnIndex(ref);
      const text = cellText(cell, strings);
      if (text !== '') cells.set(column, text);
      next = column + 1;
    }
    if (cells.size > 0) rows.push(cells);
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

async function readPptx(load: PartLoader): Promise<string> {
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
  const sections: string[] = [];
  for (const [index, part] of slideParts.entries()) {
    const slide = await requirePart(load, part, 'pptx');
    const notes = await notesText(load, part);
    const body = paragraphTexts(slide).join('\n');
    sections.push(
      [`## Slide ${index + 1}`, body, notes === '' ? '' : `Notes:\n${notes}`].filter((block) => block !== '').join('\n\n'),
    );
  }
  return sections.join('\n\n');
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

/**
 * A Markdown table. The first row is the header, and every row is padded to the widest one. The table is built up to
 * MAX_TABLE_BYTES, and the rows after that are counted, not written. A table whose header alone is over the cap (a value far
 * to the right makes the table that wide) is not written: a note gives its width instead.
 */
function markdownTable(rows: Row[]): string {
  let width = 0;
  for (const row of rows) for (const column of row.keys()) width = Math.max(width, column + 1);
  if (width === 0) return '';
  const line = (row: Row): string =>
    `| ${Array.from({ length: width }, (_, index) => escapeCell(row.get(index) ?? '')).join(' | ')} |`;
  const header = line(rows[0]);
  const divider = `| ${Array.from({ length: width }, () => '---').join(' | ')} |`;
  if (header.length + divider.length > MAX_TABLE_BYTES) return `(a table of ${width} columns is not shown: its header is over 64 KB)`;
  const lines = [header, divider];
  let size = header.length + divider.length;
  let shown = 1;
  while (shown < rows.length && size <= MAX_TABLE_BYTES) {
    const text = line(rows[shown]);
    lines.push(text);
    size += text.length + 1;
    shown += 1;
  }
  const table = lines.join('\n');
  const omitted = rows.length - shown;
  return omitted > 0 ? `${table}\n\n(${omitted} more rows not shown)` : table;
}

function escapeCell(text: string): string {
  return text.replace(/\r\n|\r|\n/g, ' ').replace(/\|/g, '\\|');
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
 */
export function parseXml(xml: string, part: string): XmlElement {
  const token = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<![^>]*>|<(\/?)([^\s\/>]+)((?:\s+[^\s=\/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  const root: XmlElement = { name: '', attrs: new Map(), children: [] };
  const open: XmlElement[] = [root];
  let elements = 0;
  let position = 0;
  for (let match = token.exec(xml); match !== null; match = token.exec(xml)) {
    if (match.index !== position) throw malformedXml(part);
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
        if (++elements > MAX_XML_ELEMENTS) throw malformedXml(part);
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

/**
 * An mc:Fallback whose parent also holds an mc:Choice. The Choice has the same content in a newer form, so the content is
 * read from the Choice only.
 */
function isFallbackOfChoice(parent: XmlElement, child: XmlElement): boolean {
  return child.name === 'Fallback' && elements(parent, 'Choice').length > 0;
}

/** Every element named `name` under `el`, in document order. */
function descendants(el: XmlElement, name: string): XmlElement[] {
  const found: XmlElement[] = [];
  const visit = (node: XmlElement): void => {
    for (const child of elements(node)) {
      if (isFallbackOfChoice(node, child)) continue;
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

/** The run and paragraph children that stand for a space: a tab (w:tab), a positional tab (w:ptab), a carriage return (w:cr) and a line break (w:br, a:br). */
const SPACE_NAMES: ReadonlySet<string> = new Set(['tab', 'ptab', 'cr', 'br']);
/** The parents of a tab or a break that are text: a run (w:r) and a paragraph (a:p). A tab stop in w:pPr is not text. */
const SPACE_PARENTS: ReadonlySet<string> = new Set(['r', 'p']);

/**
 * The character data of the elements named `textName` under `el`, in order. A tab or a break in a run is a space. The
 * elements named in `skip` are left out with everything under them, and so is an mc:Fallback next to an mc:Choice. A non-breaking
 * hyphen in a run (w:noBreakHyphen) is a hyphen.
 */
function textOf(el: XmlElement, textName: string, skip: ReadonlySet<string> = NO_NAMES): string {
  let text = '';
  for (const child of el.children) {
    if (typeof child === 'string') continue;
    if (child.name === textName) text += plainText(child);
    else if (SPACE_NAMES.has(child.name) && SPACE_PARENTS.has(el.name)) text += ' ';
    else if (child.name === 'noBreakHyphen' && SPACE_PARENTS.has(el.name)) text += '-';
    else if (!skip.has(child.name) && !isFallbackOfChoice(el, child)) text += textOf(child, textName, skip);
  }
  return text;
}
