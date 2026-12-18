/**
 * Text of epub files, for document_read. META-INF/container.xml names the package document, and its spine lists the
 * chapters in reading order. Each chapter is an XHTML document, read here block by block (paragraphs, headings, list
 * items and so on). The result is the units of the document (see units.ts).
 */
import type { OpenArchive } from '../archive-reader.js';
import { partLoader, requirePart, resolvePart, type PartLoader } from './package.js';
import { addText, newDocument, type Document } from './units.js';
import { descendants, elements, type XmlElement } from './xml.js';

/** The elements that make a block of text. A block with block elements inside it is entered rather than read. */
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
    if (!BLOCK_NAMES.has(child.name)) {
      inline += inlineText(child);
      continue;
    }
    addInline(out, inline);
    inline = '';
    if (elements(child).some((grandchild) => BLOCK_NAMES.has(grandchild.name))) readBlocks(child, out);
    else addBlock(out, child);
  }
  addInline(out, inline);
}

function addInline(out: Document, text: string): void {
  addText(out, finalLines(text));
}

/** A leaf block: its text, as a Markdown heading when it is one of h1 to h6. */
function addBlock(out: Document, el: XmlElement): void {
  const text = finalLines(inlineText(el));
  const heading = /^h([1-6])$/.exec(el.name);
  if (heading && text !== '') addText(out, `${'#'.repeat(Number(heading[1]))} ${text}`);
  else addText(out, text);
}

/** The text of inline content: white space collapsed, and a line break (br) as a new line. */
function inlineText(el: XmlElement): string {
  let text = '';
  for (const child of el.children) {
    if (typeof child === 'string') text += child.replace(/\s+/g, ' ');
    else if (SKIPPED_NAMES.has(child.name)) continue;
    else if (child.name === 'br') text += '\n';
    else text += inlineText(child);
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
