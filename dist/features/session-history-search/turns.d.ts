import { type TranscriptRecord } from './transcript.js';
export interface TurnRow {
    index: number;
    toolCalls: number;
    responseChars: number;
}
export interface SubagentRow {
    toolCalls: number;
    responseChars: number;
}
export interface TurnsReport {
    turns: TurnRow[];
    subagents: SubagentRow | null;
}
export declare function turnsOf(records: TranscriptRecord[]): TurnsReport;
export declare function formatTurns(report: TurnsReport): string;
