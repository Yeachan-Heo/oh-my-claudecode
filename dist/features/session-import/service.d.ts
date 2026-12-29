import { type ImportedConversation, type ImportProviderOption } from './types.js';
export interface SessionImportOptions {
    /** Directory the document, provenance and quarantine files are written to (the OMC `imports/` directory). */
    importsDir: string;
    provider?: ImportProviderOption;
    conversationId?: string;
}
export interface SessionImportResult {
    provider: ImportedConversation['provider'];
    format: ImportedConversation['format'];
    documentPath: string;
    provenancePath: string;
    quarantinePath?: string;
    messages: number;
    redactions: number;
    quarantined: number;
    /** True when the document was cut: a message count, a message length, or the body bounds. */
    truncated: boolean;
    sourceSha256: string;
}
export { SessionImportError } from './types.js';
/**
 * Import one explicit user-selected transcript into `importsDir`. The source is only read. Writes
 * `<slug>-<digest>.md` (the document), `<slug>-<digest>.provenance.json` and, when records were quarantined,
 * `<slug>-<digest>.quarantine.jsonl` (redacted records only). `<digest>` is `importDigest`: one per conversation.
 */
export declare function importSessionFile(sourcePath: string, options: SessionImportOptions): SessionImportResult;
