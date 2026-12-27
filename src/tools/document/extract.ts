/**
 * The units of a document file, by its format. A package is opened here and closed before the units are returned.
 */
import { readFile, stat } from 'fs/promises';
import { openZip } from '../archive-reader.js';
import { readEpub } from './epub.js';
import { withConvertedLegacy, type LegacyKind } from './legacy.js';
import { readOdf, type OdfKind } from './odf.js';
import { readOoxml, type OoxmlKind } from './ooxml.js';
import { readRtf } from './rtf.js';
import type { Document } from './units.js';

export type DocumentKind = OoxmlKind | OdfKind | 'epub' | 'rtf' | LegacyKind;

/** The largest document file that is read. A larger one is refused before it is opened. */
export const MAX_DOCUMENT_FILE_BYTES = 50 * 1024 * 1024;

/** The formats document_read reads, by their extension. */
export const DOCUMENT_EXTENSIONS = '.docx, .xlsx, .pptx, .odt, .ods, .odp, .epub, .rtf, .doc, .xls, .ppt';

/** The format of a document file, by its extension; undefined for any other file. */
export function documentKindOf(path: string): DocumentKind | undefined {
  const match = /\.(docx|xlsx|pptx|odt|ods|odp|epub|rtf|doc|xls|ppt)$/i.exec(path);
  return match ? (match[1].toLowerCase() as DocumentKind) : undefined;
}

export async function readDocumentUnits(path: string, kind: DocumentKind): Promise<Document> {
  const { size } = await stat(path);
  if (size > MAX_DOCUMENT_FILE_BYTES) {
    throw new Error(
      `Document too large: ${size} bytes (limit ${MAX_DOCUMENT_FILE_BYTES}). Extract a part of it with a dedicated tool.`,
    );
  }
  if (kind === 'rtf') return readRtf(await readFile(path));
  if (kind === 'doc' || kind === 'xls' || kind === 'ppt') {
    return withConvertedLegacy(path, kind, (converted, target) => readPackageUnits(converted, target));
  }
  return readPackageUnits(path, kind);
}

async function readPackageUnits(path: string, kind: OoxmlKind | OdfKind | 'epub'): Promise<Document> {
  const archive = await openZip(path);
  try {
    if (kind === 'epub') return await readEpub(archive);
    if (kind === 'odt' || kind === 'ods' || kind === 'odp') return await readOdf(archive, kind);
    return await readOoxml(archive, kind);
  } finally {
    await archive.close();
  }
}
