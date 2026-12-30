import type { TranscriptRead } from '../../../scripts/lib/transcript-reader.mjs';
export type GraderTarget = 'last_message' | 'trace';
export type Grader = {
    type: 'regex';
    target: GraderTarget;
    pattern: string;
} | {
    type: 'tool_used';
    tool: string;
    input_match?: string;
    min?: number;
    max?: number;
} | {
    type: 'tool_order';
    tools: string[];
} | {
    type: 'file_touched';
    path: string;
} | {
    type: 'bash_exit';
    input_match: string;
} | {
    type: 'open_tasks';
} | {
    type: 'llm';
    criterion: string;
};
export interface GraderOutcome {
    type: Grader['type'];
    passed: boolean;
    detail: string;
}
export type GradeSource = Pick<TranscriptRead, 'entries' | 'lastAssistantText' | 'filesTouched'>;
export declare function parseGraders(value: unknown): Grader[];
export declare function runGraders(graders: Grader[], source: GradeSource): GraderOutcome[];
