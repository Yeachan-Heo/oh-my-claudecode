/**
 * Text of epub files, for document_read. META-INF/container.xml names the package document, and its spine lists the
 * chapters in reading order. Each chapter is an XHTML document, read here block by block (paragraphs, headings, list
 * items and so on). The result is the units of the document (see units.ts).
 */
import type { OpenArchive } from '../archive-reader.js';
import { partLoader, requirePart, resolvePart, type PartLoader } from './package.js';
import { addTable, addText, newDocument, type Document } from './units.js';
import { descendants, elements, type XmlElement } from './xml.js';

/** The elements that make a block of text. An element that holds a block at any depth is entered rather than read as inline text. */
const BLOCK_NAMES: ReadonlySet<string> = new Set([
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'li',
  'dt',
  'dd',
  'blockquote',
  'pre',
  'caption',
  'figcaption',
  'div',
  'section',
  'article',
  'header',
  'footer',
  'aside',
  'ul',
  'ol',
  'dl',
  'table',
  'tr',
  'td',
  'th',
]);

/** The elements left out of the text: scripts and styles, and the ruby annotations (rt, rp). */
const SKIPPED_NAMES: ReadonlySet<string> = new Set(['script', 'style', 'rt', 'rp']);

/** The row groups of a table, whose rows are read as the rows of the table. */
const ROW_GROUPS: ReadonlySet<string> = new Set(['thead', 'tbody', 'tfoot']);

/** The most characters of one text unit. A longer text is split, so that every part of it has an offset of its own. */
const MAX_UNIT_CHARS = 8192;

/** The units of an epub package. The package must be a zip, opened by the caller. */
export async function readEpub(archive: OpenArchive): Promise<Document> {
  const load = partLoader(archive);
  const container = await requirePart(load, 'META-INF/container.xml', 'epub');
  const packagePath = descendants(container, 'rootfile')[0]?.attrs.get('full-path');
  if (!packagePath) throw new Error('Not an epub file: META-INF/container.xml names no package document');
  const packageDocument = await requirePart(load, packagePath, 'epub');
  const manifest = manifestOf(packageDocument, packagePath);
  const out = newDocument();
  for (const [index, ref] of descendants(packageDocument, 'itemref').entries()) {
    const idref = ref.attrs.get('idref') ?? '';
    const chapterPath = manifest.get(idref);
    if (chapterPath === undefined) throw new Error(`Not an epub file: spine item ${idref} is not in the manifest`);
    addText(out, `## Chapter ${index + 1}`);
    await readChapter(load, chapterPath, out);
  }
  return out;
}

/** The part of each manifest item, by its id. Hrefs are relative to the package document. */
function manifestOf(packageDocument: XmlElement, packagePath: string): Map<string, string> {
  const manifest = new Map<string, string>();
  for (const item of descendants(packageDocument, 'item')) {
    const id = item.attrs.get('id');
    const href = item.attrs.get('href');
    if (id === undefined || href === undefined) continue;
    manifest.set(id, resolvePart(packagePath, decodeHref(href, packagePath)));
  }
  return manifest;
}

/** An href is a URL: its escapes (%20) name the file. */
function decodeHref(href: string, packagePath: string): string {
  try {
    return decodeURIComponent(href);
  } catch {
    throw new Error(`Not an epub file: malformed href in ${packagePath}: ${href.slice(0, 120)}`);
  }
}

async function readChapter(load: PartLoader, chapterPath: string, out: Document): Promise<void> {
  const root = await requirePart(load, chapterPath, 'epub');
  readBlocks(descendants(root, 'body')[0] ?? root, out);
}

/**
 * The blocks of an element, in order. Text that is not in a block (text and inline elements between blocks) is one
 * text unit of its own.
 */
function readBlocks(el: XmlElement, out: Document): void {
  let inline = '';
  for (const child of el.children) {
    if (typeof child === 'string') {
      inline += child.replace(/\s+/g, ' ');
      continue;
    }
    if (SKIPPED_NAMES.has(child.name)) continue;
    if (!holdsBlock(child)) {
      inline += child.name === 'br' ? '\n' : inlineText(child);
      continue;
    }
    addInline(out, inline);
    inline = '';
    if (child.name === 'table' && !isLayoutTable(child)) addDataTable(out, child);
    else if (elements(child).some(holdsBlock)) readBlocks(child, out);
    else addBlock(out, child);
  }
  addInline(out, inline);
}

/** Whether an element is a block, or holds one at any depth. */
function holdsBlock(el: XmlElement): boolean {
  return BLOCK_NAMES.has(el.name) || elements(el).some(holdsBlock);
}

/**
 * Whether a table is a layout table: a cell of it holds more than one block, or a block other than a paragraph (a heading,
 * a list, a nested table). A layout table is read block by block, so every paragraph has an offset of its own. A cell that
 * holds text or a single paragraph is a data cell.
 */
function isLayoutTable(table: XmlElement): boolean {
  return [...descendants(table, 'td'), ...descendants(table, 'th')].some((cell) => {
    const blocks = blocksIn(cell);
    return blocks.length > 1 || blocks.some((block) => block.name !== 'p');
  });
}

/** The block elements under an element, at any depth, in document order. */
function blocksIn(el: XmlElement): XmlElement[] {
  return elements(el).flatMap((child) => (BLOCK_NAMES.has(child.name) ? [child, ...blocksIn(child)] : blocksIn(child)));
}

/** A table: its caption is a text unit before its rows, which are row units. Its cells hold text or one paragraph each. */
function addDataTable(out: Document, table: XmlElement): void {
  for (const caption of elements(table)) {
    if (caption.name === 'caption') addBlock(out, caption);
  }
  addTable(out, tableRows(table));
}

/** The rows of a table, in order, each as the text of its cells. The row groups (thead, tbody, tfoot) are entered. */
function tableRows(table: XmlElement): string[][] {
  const rows: string[][] = [];
  collectRows(table, rows);
  return rows;
}

function collectRows(el: XmlElement, rows: string[][]): void {
  for (const child of elements(el)) {
    if (child.name === 'tr') {
      const cells = elements(child)
        .filter((cell) => cell.name === 'td' || cell.name === 'th')
        .map((cell) => finalLines(inlineText(cell)));
      if (cells.length > 0) rows.push(cells);
    } else if (ROW_GROUPS.has(child.name)) {
      collectRows(child, rows);
    }
  }
}

function addInline(out: Document, text: string): void {
  addUnits(out, finalLines(text));
}

/** Adds text as units, split at a line break or a space when it is longer than MAX_UNIT_CHARS. */
function addUnits(out: Document, text: string): void {
  let rest = text;
  while (rest.length > MAX_UNIT_CHARS) {
    let cut = rest.lastIndexOf('\n', MAX_UNIT_CHARS);
    if (cut <= 0) cut = rest.lastIndexOf(' ', MAX_UNIT_CHARS);
    const separated = cut > 0;
    if (!separated) {
      cut = MAX_UNIT_CHARS;
      if (/[\uD800-\uDBFF]/.test(rest[cut - 1])) cut--;
    }
    addText(out, rest.slice(0, cut));
    rest = rest.slice(separated ? cut + 1 : cut);
  }
  addText(out, rest);
}

/** A leaf block: its text, as a Markdown heading when it is one of h1 to h6. A preformatted block keeps its white space. */
function addBlock(out: Document, el: XmlElement): void {
  if (el.name === 'pre') {
    addUnits(out, inlineText(el, true).replace(/^\n+|\s+$/g, ''));
    return;
  }
  const text = finalLines(inlineText(el));
  const heading = /^h([1-6])$/.exec(el.name);
  addUnits(out, heading && text !== '' ? `${'#'.repeat(Number(heading[1]))} ${text}` : text);
}

/**
 * The text of inline content: a line break (br) as a new line, and the blocks inside it on lines of their own. White
 * space collapses to one space unless `keepSpace` is set.
 */
function inlineText(el: XmlElement, keepSpace = false): string {
  let text = '';
  for (const child of el.children) {
    if (typeof child === 'string') text += keepSpace ? child : child.replace(/\s+/g, ' ');
    else if (SKIPPED_NAMES.has(child.name)) continue;
    else if (child.name === 'br') text += '\n';
    else if (BLOCK_NAMES.has(child.name)) text += `\n${inlineText(child, keepSpace)}\n`;
    else text += inlineText(child, keepSpace);
  }
  return text;
}

/** The text with each line trimmed, and empty lines left out. */
function finalLines(text: string): string {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .join('\n');
}
