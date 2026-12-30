import { type TranscriptRecord } from './transcript.js';
import type { CostOf } from '../usage-ledger/index.js';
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
export type ProviderOf = (model: string) => string;
export interface SessionCost {
    models: Record<string, number | null>;
    subagents: Record<string, {
        tokens: UsageTotals;
        usd: number | null;
    }>;
    providers: Record<string, string>;
    total: number;
    partial: boolean;
}
export interface SessionReport extends SessionUsage {
    cost?: SessionCost | null;
    hookChars?: number;
}
export declare function zeroUsage(): UsageTotals;
export declare function addUsage(total: UsageTotals, usage: Record<string, unknown>): void;
type UsageRecord = TranscriptRecord & {
    usage: Record<string, unknown>;
};
export declare function countedRecords(records: TranscriptRecord[]): UsageRecord[];
export declare function usageOf(sessionId: string, records: TranscriptRecord[]): SessionUsage;
export declare function costOfSession(records: TranscriptRecord[], costOf: CostOf, providerOf: ProviderOf): SessionCost | null;
export declare function hookCharsOf(records: TranscriptRecord[]): number;
export declare function formatUsage(sessions: SessionReport[]): string;
export {};
