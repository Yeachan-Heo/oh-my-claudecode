/**
 * The XML reader of the document packages (docx, xlsx, pptx, odt, ods, odp, epub). A part needs only elements,
 * attributes and text, so no XML library is used. Element names are compared without their namespace prefix (w:p is
 * p). Attribute names are compared as written (r:id, w:val, table:name).
 */

export interface XmlElement {
  name: string;
  attrs: Map<string, string>;
  children: Array<XmlElement | string>;
}

const NO_NAMES: ReadonlySet<string> = new Set<string>();

/** A part that does not parse. The reader of a document may skip an optional part of this kind. */
export class MalformedXml extends Error {}

export function malformedXml(part: string): Error {
  return new MalformedXml(`Malformed XML in ${part}`);
}

/**
 * The most elements one document may hold in all its parts together, counted as they are parsed. A cell with a value takes at
 * least two elements (c and v) and a row one more, so a workbook of about a million filled cells is over the budget. The
 * whole document is parsed before the first page is cut, so the budget applies to every page.
 */
export const MAX_DOCUMENT_ELEMENTS = 2_000_000;

/** The elements a package may still hold: every part of the package draws on the same count. */
export interface ElementBudget {
  remaining: number;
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

/** The deepest element nesting of a part. The parts of the packages nest far less. */
const MAX_XML_DEPTH = 256;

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
export function elements(el: XmlElement, name?: string): XmlElement[] {
  const found: XmlElement[] = [];
  for (const child of el.children) {
    if (typeof child !== 'string' && (name === undefined || child.name === name)) found.push(child);
  }
  return found;
}

/** The elements named `name` among the children of `el`, and among those that content controls (sdt, sdtContent) wrap. */
export function wrappedElements(el: XmlElement, name: string): XmlElement[] {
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
export function chosenBranch(alternate: XmlElement): XmlElement | undefined {
  return elements(alternate, 'Choice')[0] ?? elements(alternate, 'Fallback')[0];
}

/** Every element named `name` under `el`, in document order. */
export function descendants(el: XmlElement, name: string): XmlElement[] {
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
export function plainText(el: XmlElement): string {
  return el.children.map((child) => (typeof child === 'string' ? child : plainText(child))).join('');
}

/**
 * The character data of the elements named `textName` under `el`, in order. A tab or a positional tab (w:ptab) is a tab, a break or a
 * carriage return is a line break, and a non-breaking hyphen (w:noBreakHyphen) is a hyphen. Paragraph properties (pPr) hold tab stops, not text, and are left out with the elements
 * named in `skip`. Of an AlternateContent only one branch is read: see alternateText.
 */
export function textOf(el: XmlElement, textName: string, skip: ReadonlySet<string> = NO_NAMES): string {
  let text = '';
  for (const child of el.children) {
    if (typeof child === 'string') continue;
    if (child.name === textName) text += plainText(child);
    else if (child.name === 'tab' || child.name === 'ptab') text += '\t';
    else if (child.name === 'noBreakHyphen') text += '-';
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
