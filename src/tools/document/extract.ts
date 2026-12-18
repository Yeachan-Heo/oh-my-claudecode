/**
 * The units of a document file, by its format. A package is opened here and closed before the units are returned.
 */
import { openZip } from '../archive-reader.js';
import { readOdf, type OdfKind } from './odf.js';
import { readOoxml, type OoxmlKind } from './ooxml.js';
import type { Document } from './units.js';

export type DocumentKind = OoxmlKind | OdfKind;

/** The formats document_read reads, by their extension. */
export const DOCUMENT_EXTENSIONS = '.docx, .xlsx, .pptx, .odt, .ods, .odp';

/** The format of a document file, by its extension; undefined for any other file. */
export function documentKindOf(path: string): DocumentKind | undefined {
  const match = /\.(docx|xlsx|pptx|odt|ods|odp)$/i.exec(path);
  return match ? (match[1].toLowerCase() as DocumentKind) : undefined;
}

export async function readDocumentUnits(path: string, kind: DocumentKind): Promise<Document> {
  const archive = await openZip(path);
  try {
    if (kind === 'odt' || kind === 'ods' || kind === 'odp') return await readOdf(archive, kind);
    return await readOoxml(archive, kind);
  } finally {
    await archive.close();
  }
}
