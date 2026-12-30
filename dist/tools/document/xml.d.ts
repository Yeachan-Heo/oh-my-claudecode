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
/** A part that does not parse. The reader of a document may skip an optional part of this kind. */
export declare class MalformedXml extends Error {
}
export declare function malformedXml(part: string): Error;
/**
 * The most elements one document may hold in all its parts together, counted as they are parsed. A cell with a value takes at
 * least two elements (c and v) and a row one more, so a workbook of about a million filled cells is over the budget. The
 * whole document is parsed before the first page is cut, so the budget applies to every page.
 */
export declare const MAX_DOCUMENT_ELEMENTS = 2000000;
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
export declare function parseXml(xml: string, part: string, budget?: ElementBudget): XmlElement;
/** The direct children of `el` that are elements, optionally only those named `name`. */
export declare function elements(el: XmlElement, name?: string): XmlElement[];
/** The elements named `name` among the children of `el`, and among those that content controls (sdt, sdtContent) wrap. */
export declare function wrappedElements(el: XmlElement, name: string): XmlElement[];
/**
 * The branch of an mc:AlternateContent that is read: the first Choice, or else the Fallback. The other branch repeats the
 * same content for a reader that does not know the Choice, so it is not read.
 */
export declare function chosenBranch(alternate: XmlElement): XmlElement | undefined;
/** Every element named `name` under `el`, in document order. */
export declare function descendants(el: XmlElement, name: string): XmlElement[];
/** All character data under `el`, in order. */
export declare function plainText(el: XmlElement): string;
/**
 * The character data of the elements named `textName` under `el`, in order. A tab or a positional tab (w:ptab) is a tab, a break or a
 * carriage return is a line break, and a non-breaking hyphen (w:noBreakHyphen) is a hyphen. Paragraph properties (pPr) hold tab stops, not text, and are left out with the elements
 * named in `skip`. Of an AlternateContent only one branch is read: see alternateText.
 */
export declare function textOf(el: XmlElement, textName: string, skip?: ReadonlySet<string>): string;
