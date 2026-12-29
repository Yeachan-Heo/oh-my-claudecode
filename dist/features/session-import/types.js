export class SessionImportError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.name = 'SessionImportError';
        this.code = code;
    }
}
/** Limits from the gajae-code session import (MIT), kept as the bounds of the imported document. */
export const SOURCE_MAX_BYTES = 64 * 1024 * 1024;
export const MAX_MESSAGES = 5000;
export const MAX_MESSAGE_CHARS = 16000;
export const MAX_DOCUMENT_HEAD_CHARS = 20000;
export const MAX_DOCUMENT_TAIL_CHARS = 100000;
export const MAX_QUARANTINE_RECORDS = 512;
