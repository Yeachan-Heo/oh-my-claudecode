/**
 * `omc doctor cache` - the SessionStart context of the last runs: which sections change between runs and where they stand, and
 * the share of the first turn of the last sessions of this project that is read from the prompt cache.
 *
 * The runs are the fingerprint lines of scripts/lib/start-fingerprint.mjs. The sessions are the transcripts of this project,
 * read with the session transcript reader (scripts/lib/transcript-reader.mjs).
 */
import { type SectionEntry } from '../../../scripts/lib/start-fingerprint.mjs';
export interface DoctorCacheOptions {
    json?: boolean;
    /** How many of the last start runs the section table covers. */
    runs?: number;
    /** How many of the last sessions of this project the first-turn table covers. */
    sessions?: number;
}
export interface FirstTurnCache {
    session: string;
    read: number;
    creation: number;
    /** Share of the cached input that was read rather than written: read / (read + creation). Null when neither is counted. */
    share: number | null;
}
export interface CacheReport {
    file: string;
    runs: number;
    sections: SectionEntry[];
    warnings: string[];
    firstTurns: FirstTurnCache[];
}
export declare function cacheShare(read: number, creation: number): number | null;
/** `omc doctor cache`. Always exits 0: the report describes the start context, it does not gate anything. */
export declare function doctorCacheCommand(options: DoctorCacheOptions, cwd?: string): Promise<number>;
