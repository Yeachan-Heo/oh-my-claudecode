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

export function malformedXml(part: string): Error {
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

/**
 * An mc:Fallback whose parent also holds an mc:Choice. The Choice has the same content in a newer form, so the content is
 * read from the Choice only.
 */
export function isFallbackOfChoice(parent: XmlElement, child: XmlElement): boolean {
  return child.name === 'Fallback' && elements(parent, 'Choice').length > 0;
}

/** Every element named `name` under `el`, in document order. */
export function descendants(el: XmlElement, name: string): XmlElement[] {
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
export function plainText(el: XmlElement): string {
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
export function textOf(el: XmlElement, textName: string, skip: ReadonlySet<string> = NO_NAMES): string {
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
