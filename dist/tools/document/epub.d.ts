/**
 * Text of epub files, for document_read. META-INF/container.xml names the package document, and its spine lists the
 * chapters in reading order. Each chapter is an XHTML document, read here block by block (paragraphs, headings, list
 * items and so on). The result is the units of the document (see units.ts).
 */
import type { OpenArchive } from '../archive-reader.js';
import { type Document } from './units.js';
/** The units of an epub package. The package must be a zip, opened by the caller. */
export declare function readEpub(archive: OpenArchive): Promise<Document>;
