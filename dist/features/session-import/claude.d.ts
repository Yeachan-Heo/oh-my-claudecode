import { type ParsedImport } from './types.js';
/** Parse a Claude Code session transcript (JSONL). */
export declare function parseClaudeCodeTranscript(text: string): ParsedImport;
/** The conversations of a claude.ts export: an array, or one conversation object. */
export declare function claudeExportConversations(text: string): Record<string, unknown>[];
/**
 * Parse one conversation of a claude.ts export. A file with several conversations needs `conversationId`; without it
 * the error lists them so the caller can choose.
 */
export declare function parseClaudeExport(text: string, conversationId: string | undefined): ParsedImport;
