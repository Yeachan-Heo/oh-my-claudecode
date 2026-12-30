import { type LoggerLike, type TranscriptScope } from '../../features/session-history-search/transcript.js';
export interface SessionGradeOptions extends TranscriptScope {
    graders?: string;
    grade?: string;
    source?: string;
    ref?: string;
    reason?: string;
    all?: boolean;
    since?: string;
    activeWindow?: number;
    json?: boolean;
    out?: string;
}
export declare function gradesDirOf(workingDirectory: string | undefined): string;
export declare function sessionGradeCommand(target: string | undefined, options: SessionGradeOptions, logger?: LoggerLike): Promise<number>;
export interface SessionGradesOptions {
    json?: boolean;
    workingDirectory?: string;
}
export declare function sessionGradesCommand(sessionId: string, options: SessionGradesOptions, logger?: LoggerLike): Promise<number>;
