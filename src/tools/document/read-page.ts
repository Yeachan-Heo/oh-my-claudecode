/**
 * One page of a document file, as document_read returns it. It runs in the tool worker (see run-in-worker.ts), so a read
 * that does not end is stopped by its time limit. The page is returned with the line that names its units and the
 * offset of the next page.
 */
import { readDocumentUnits, type DocumentKind } from './extract.js';
import { pageOf } from './paginate.js';
import { withoutControls } from './units.js';

export interface DocumentPageRequest {
  path: string;
  kind: DocumentKind;
  offset: number;
  limit?: number;
}

export async function readDocumentPage(request: DocumentPageRequest): Promise<string> {
  const doc = await readDocumentUnits(request.path, request.kind);
  const page = pageOf(doc, request.offset, request.limit);
  const footer = [
    page.to > page.from ? `[units ${page.from + 1}-${page.to} of ${page.count}]` : '',
    page.to < page.count ? `next_offset: ${page.to}` : '',
  ];
  // The text of a document can hold control characters that a numeric reference names.
  return [withoutControls(page.text), ...footer].filter((block) => block !== '').join('\n\n');
}
