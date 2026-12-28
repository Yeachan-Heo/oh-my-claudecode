/**
 * Replays a saved Claude transcript as ACP session/update payloads, for session/load. The turns are
 * not run again: the SDK only continues the conversation.
 */
import type { TranscriptEntry } from '../../../scripts/lib/transcript-reader.mjs';
export declare function historyUpdates(entries: TranscriptEntry[]): Array<Record<string, unknown>>;
