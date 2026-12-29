import type { ParsedImport } from './types.js';
/** Parse a Codex rollout JSONL transcript. See `duplicateMessageLines` for how response items and event_msg mirrors are joined. */
export declare function parseCodexRollout(text: string): ParsedImport;
