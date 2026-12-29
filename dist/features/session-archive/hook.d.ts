export interface SessionArchiveHookResult {
    enabled: boolean;
    archived: number;
    errors: string[];
}
export declare function cleanupPeriodDays(): number;
export declare function runSessionArchiveHook(now?: number): SessionArchiveHookResult;
