import type { TranscriptRecord } from './transcript.js';
export declare const RESULT_LIMIT_CHARS = 2000;
export type ExportItem = {
    kind: 'assistant';
    text: string;
} | {
    kind: 'tool';
    text: string;
} | {
    kind: 'result';
    text: string;
};
export interface ExportTurn {
    index: number;
    user: string;
    items: ExportItem[];
}
export declare function exportTurns(records: TranscriptRecord[], full: boolean): ExportTurn[];
export declare function toMarkdown(sessionId: string, turns: ExportTurn[]): string;
