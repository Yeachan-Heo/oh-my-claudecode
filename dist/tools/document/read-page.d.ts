/**
 * One page of a document file, as document_read returns it. It runs in the tool worker (see run-in-worker.ts), so a read
 * that does not end is stopped by its time limit. The page is returned with the line that names its units and the
 * offset of the next page.
 */
import { type DocumentKind } from './extract.js';
export interface DocumentPageRequest {
    path: string;
    kind: DocumentKind;
    offset: number;
    limit?: number;
}
export declare function readDocumentPage(request: DocumentPageRequest): Promise<string>;
