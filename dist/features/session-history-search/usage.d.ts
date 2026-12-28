import { type TranscriptRecord } from './transcript.js';
export interface UsageTotals {
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens: number;
    cache_read_input_tokens: number;
}
export interface SessionUsage {
    sessionId: string;
    models: Record<string, UsageTotals>;
    subagents: UsageTotals | null;
}
export declare function zeroUsage(): UsageTotals;
export declare function addUsage(total: UsageTotals, usage: Record<string, unknown>): void;
export declare function usageOf(sessionId: string, records: TranscriptRecord[]): SessionUsage;
export declare function formatUsage(sessions: SessionUsage[]): string;
