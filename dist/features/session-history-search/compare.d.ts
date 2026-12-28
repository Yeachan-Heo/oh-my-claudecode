import type { TranscriptRecord } from './transcript.js';
export interface SessionSummary {
    turns: number;
    durationSeconds: number;
    tokens: number;
    tools: Record<string, number>;
}
export interface CompareRow {
    metric: string;
    a: number;
    b: number;
    delta: number;
}
export declare function summarize(sessionId: string, records: TranscriptRecord[]): SessionSummary;
export declare function compareRows(a: SessionSummary, b: SessionSummary): CompareRow[];
export declare function formatCompare(idA: string, idB: string, rows: CompareRow[]): string;
