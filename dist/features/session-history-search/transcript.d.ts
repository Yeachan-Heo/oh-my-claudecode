import { type TranscriptEntry } from '../../../scripts/lib/transcript-reader.mjs';
export interface LoggerLike {
    log: (message?: unknown) => void;
    error: (message?: unknown) => void;
}
export interface TranscriptScope {
    workingDirectory?: string;
    project?: string;
}
export interface SessionTranscriptRef {
    sessionId: string;
    file: string;
}
export interface TranscriptRecord {
    agent: string | null;
    isSidechain: boolean;
    ts: string | null;
    model: string | null;
    messageId: string | null;
    usage: Record<string, unknown> | null;
    entries: TranscriptEntry[];
}
export type Lookup = {
    ok: true;
    ref: SessionTranscriptRef;
} | {
    ok: false;
    message: string;
};
export declare const SUBAGENT_TOOLS: ReadonlySet<string>;
export declare function messageOf(error: unknown): string;
export declare function runSessionCommand(logger: LoggerLike, body: () => Promise<number>): Promise<number>;
export declare function timeOf(ts: string | null): number;
export declare function listSessionTranscripts(scope: TranscriptScope): SessionTranscriptRef[];
export declare function isSessionTranscript(file: string): boolean;
export declare function lookupSession(sessionId: string, scope: TranscriptScope): Lookup;
export declare function subagentFiles(ref: SessionTranscriptRef): Array<{
    file: string;
    agent: string;
}>;
export interface LoadedTranscript {
    entries: TranscriptEntry[];
    skipped: number;
}
export declare function loadTranscript(ref: SessionTranscriptRef, subagents: boolean, { withHooks }?: {
    withHooks?: boolean;
}): Promise<LoadedTranscript>;
export declare function isMainRecord(record: TranscriptRecord): boolean;
export declare function groupRecords(entries: TranscriptEntry[]): TranscriptRecord[];
export declare function dropRepeatedRows(records: TranscriptRecord[]): TranscriptRecord[];
export declare function recordsOf(entries: TranscriptEntry[], subagents: boolean): TranscriptRecord[];
