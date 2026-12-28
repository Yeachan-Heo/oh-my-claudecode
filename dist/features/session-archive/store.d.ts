export type SessionArchiveErrorCode = 'not-found' | 'ambiguous' | 'exists' | 'integrity' | 'invalid';
export declare class SessionArchiveError extends Error {
    readonly code: SessionArchiveErrorCode;
    constructor(code: SessionArchiveErrorCode, message: string);
}
export interface TranscriptFile {
    sessionId: string;
    project: string;
    filePath: string;
    mtimeMs: number;
    size: number;
}
export interface ArchivedSubagent {
    name: string;
    bytes: number;
    sha256: string;
    archiveSha256: string;
}
export interface ArchiveMeta {
    sessionId: string;
    project: string;
    archivedAt: string;
    bytes: number;
    sha256: string;
    archiveSha256: string;
    sourceMtimeMs: number;
    title: string | null;
    subagents: ArchivedSubagent[];
}
export declare function archiveRoot(): string;
export declare function listTranscripts(): TranscriptFile[];
export declare function archiveTranscripts(transcripts: TranscriptFile[], options?: {
    move?: boolean;
}): ArchiveMeta[];
export declare function archiveSession(sessionId: string, options?: {
    move?: boolean;
}): ArchiveMeta;
export declare function listArchives(): ArchiveMeta[];
export declare function readArchiveMeta(project: string, sessionId: string): ArchiveMeta | undefined;
export declare function restoreSession(sessionId: string, options?: {
    force?: boolean;
}): {
    path: string;
    meta: ArchiveMeta;
};
export declare function openArchivedSession(sessionId: string): string;
export declare function parseDurationMs(spec: string): number;
export declare function prunePlan(options: {
    keepDays: number;
    maxEntries: number;
    now?: number;
}): ArchiveMeta[];
export declare function deleteArchives(metas: ArchiveMeta[]): void;
