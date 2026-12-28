import { type GraderOutcome, type Grader } from './graders.js';
export declare const DEFAULT_ACTIVE_WINDOW_SECONDS = 120;
export declare const GRADER_RULES_VERSION = 3;
export interface SessionRef {
    sessionId: string;
    file: string;
}
export interface StoredGraders {
    transcriptSha256: string;
    gradersSha256: string;
    rules: number;
    passed: boolean;
    results: GraderOutcome[];
    gradedAt: string;
}
export type Verdict = 'pass' | 'fail';
export interface ExternalGrade {
    grade: Verdict;
    source: string;
    ref: string;
    reason: string | null;
    gradedAt: string;
}
export interface GradeRecord {
    sessionId: string;
    graders: StoredGraders | null;
    external: ExternalGrade | null;
}
export interface SessionGradeResult {
    sessionId: string;
    status: 'graded' | 'unchanged' | 'skipped_active' | 'unreadable';
    passed?: boolean;
    graders?: GraderOutcome[];
    grade?: Verdict;
    message?: string;
}
export interface GradeTiming {
    now: number;
    activeWindowSeconds: number;
}
export declare function assertSessionId(sessionId: string): void;
export declare function readGradeRecord(gradesDir: string, sessionId: string): GradeRecord;
export declare function gradeWithGraders(ref: SessionRef, graders: Grader[], gradersSha256: string, gradesDir: string, timing: GradeTiming): Promise<SessionGradeResult>;
export interface ExternalVerdict {
    grade: Verdict;
    source: string;
    ref: string;
    reason: string | null;
}
export declare function recordExternalGrade(ref: SessionRef, verdict: ExternalVerdict, gradesDir: string, timing: GradeTiming): SessionGradeResult;
export declare function gradeExitCode(results: SessionGradeResult[]): number;
