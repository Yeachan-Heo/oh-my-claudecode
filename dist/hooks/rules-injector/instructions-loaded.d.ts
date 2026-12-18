/**
 * InstructionsLoaded journal.
 *
 * Claude Code reports each rule or instruction file it loads natively with an
 * InstructionsLoaded event. scripts/instructions-loaded-journal.mjs appends one
 * JSON line per event to a per-session journal kept here. The rules and
 * directory-context injectors read the journal and skip those files, so the
 * same content is not put into the context twice (OMC_RULES_NATIVE_DEDUPE).
 */
export interface InstructionsLoadedEntry {
    realpath: string;
    load_reason: string;
    ts: number;
}
/** Skipping files that Claude Code loaded natively is on unless OMC_RULES_NATIVE_DEDUPE=0. */
export declare function isNativeDedupeEnabled(): boolean;
/** Append one load event for `filePath`. The path is stored by its realpath, as the injectors compare realpaths. */
export declare function recordInstructionsLoaded(sessionId: string, filePath: string, loadReason: string, ts?: number): void;
/** Realpaths of the files that Claude Code reported as loaded in this session. A missing journal is empty. */
export declare function loadInstructionsLoadedRealPaths(sessionId: string): Set<string>;
/** Remove the session journal, e.g. at a compaction: the files it lists are no longer in the context. */
export declare function clearInstructionsLoaded(sessionId: string): void;
