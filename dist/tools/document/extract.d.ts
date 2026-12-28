import { type LegacyKind } from './legacy.js';
import { type OdfKind } from './odf.js';
import { type OoxmlKind } from './ooxml.js';
import type { Document } from './units.js';
export type DocumentKind = OoxmlKind | OdfKind | 'epub' | 'rtf' | LegacyKind;
/** The largest document file that is read. A larger one is refused before it is opened. */
export declare const MAX_DOCUMENT_FILE_BYTES: number;
/** The formats document_read reads, by their extension. */
export declare const DOCUMENT_EXTENSIONS = ".docx, .xlsx, .pptx, .odt, .ods, .odp, .epub, .rtf, .doc, .xls, .ppt";
/** The format of a document file, by its extension; undefined for any other file. */
export declare function documentKindOf(path: string): DocumentKind | undefined;
export declare function readDocumentUnits(path: string, kind: DocumentKind): Promise<Document>;
