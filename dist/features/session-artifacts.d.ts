export interface SessionTarget {
    filePath: string;
    sourceType: 'project-transcript' | 'legacy-transcript' | 'session-archive' | 'omc-session-summary' | 'omc-session-replay';
    fileSessionId?: string;
    artifactProject?: string;
}
export declare function listJsonFiles(rootDir: string): string[];
/**
 * True for a real directory that shares no storage, under any name, with the .omc of HOME
 * or of a parent directory, or with one of `sharedDirectories`. `names` limits the check to
 * those subdirectories of `root`.
 */
export declare function isUnsharedStateDirectory(root: string, sharedDirectories?: string[], names?: string[]): boolean;
export declare function isProjectStateRoot(projectRoot: string, root: string, names?: string[]): boolean;
export declare function listSessionArtifacts(projectRoot: string): SessionTarget[];
/**
 * The Claude transcript of each session started in this project: `<claude config>/projects/<encoded root>/<id>.jsonl`,
 * the direct files only. Subagent transcripts sit in subfolders and are not listed.
 */
export declare function listProjectTranscripts(projectRoot: string): SessionTarget[];
export declare function sessionIdentity(target: SessionTarget, entry: Record<string, unknown>): {
    sessionId: string;
    projectPath: string | undefined;
} | null;
