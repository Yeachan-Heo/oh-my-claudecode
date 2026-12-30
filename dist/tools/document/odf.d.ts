/**
 * Text of the OpenDocument packages odt, ods and odp, for document_read. The text of all three is in content.xml: the
 * body of an odt is its text, an ods holds its tables as sheets, and an odp holds its pages as slides. The result is
 * the units of the document (see units.ts).
 */
import type { OpenArchive } from '../archive-reader.js';
import { type Document } from './units.js';
export type OdfKind = 'odt' | 'ods' | 'odp';
/** The units of an OpenDocument package. The package must be a zip, opened by the caller. */
export declare function readOdf(archive: OpenArchive, kind: OdfKind): Promise<Document>;
