/**
 * The imported continuation document: the conversation as Markdown inside an `<imported-session>` block.
 * Adapted from gajae-code (MIT), packages/coding-agent/src/session-import/provider-service.ts (renderImportContext).
 */
import { type ImportedConversation } from './types.js';
/**
 * Bound a body above head + tail characters to its first 20000 and last 100000 characters, with a note on what was
 * elided between them.
 */
export declare function boundDocumentBody(body: string): {
    text: string;
    truncated: boolean;
};
export declare function renderImportDocument(conversation: ImportedConversation): {
    text: string;
    truncated: boolean;
};
