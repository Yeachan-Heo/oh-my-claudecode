export declare const ULTRAGOAL_INSPECTION_VERSION = "omc_ultragoal_inspection_v1";
export interface UltragoalInspectionFinding {
    code: 'R1' | 'R2' | 'R3' | 'R4' | 'R5' | 'R6' | 'R7';
    goalId: string | null;
    expected: string;
    actual: string;
}
export interface UltragoalInspection {
    version: typeof ULTRAGOAL_INSPECTION_VERSION;
    findings: UltragoalInspectionFinding[];
    /** `none`, `append-ledger:<goalId>:<event>` (the plan is newer than the ledger), or `manual`. */
    recovery_decision: string;
}
/**
 * Read-only comparison of goals.json with ledger.jsonl. Nothing is written.
 * Checkpoints write goals.json before they append to the ledger, so a crash between the two leaves them disagreeing.
 */
export declare function inspectUltragoal(cwd: string, planId?: string): Promise<UltragoalInspection>;
