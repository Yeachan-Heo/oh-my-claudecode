/**
 * Marker written after a spoken request reaches a pane. The prompt hook of the session in that pane reads it
 * (scripts/lib/voice-pending.mjs). Each pane has its own marker, so a prompt in another session cannot take it.
 */
/** The marker of a pane: `%7` has `voice-pending-_7.json`. The hook builds the same name from its own pane id. */
export declare function voicePendingPath(paneId: string): string;
export declare function writeVoicePending(paneId: string, now: number): void;
