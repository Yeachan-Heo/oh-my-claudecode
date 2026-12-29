/**
 * The marker the next session start reads (scripts/lib/session-import-pointer.mjs). A marker whose pointer would not fit
 * the startup line is refused here: the session start would skip it and never clear it. The marker records the
 * document's sha256, so the session start shows only the document that was queued.
 */
export declare function queuePendingImport(importsDir: string, documentFile: string): void;
