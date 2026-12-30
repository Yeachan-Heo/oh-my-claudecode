/**
 * Text of the Office Open XML packages docx, xlsx and pptx, for document_read. The parts are read through the package
 * loader, and each part is parsed by the XML reader in xml.ts. The result is the units of the document (see units.ts).
 *
 * Element names are compared without their namespace prefix (w:p is p). Attribute names are compared as written
 * (r:id, w:val).
 */
import type { OpenArchive } from '../archive-reader.js';
import { type Document } from './units.js';
export type OoxmlKind = 'docx' | 'xlsx' | 'pptx';
/**
 * The units of a package. The package must be a zip, opened by the caller. Its parts hold at most `elementLimit` elements
 * in all, and a part past that is refused as too large.
 */
export declare function readOoxml(archive: OpenArchive, kind: OoxmlKind, elementLimit?: number): Promise<Document>;
