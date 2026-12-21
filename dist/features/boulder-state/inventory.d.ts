/**
 * Plan inventory
 *
 * Lists saved planner and ultragoal plans, moves them to and from their archive
 * folders, and prints an assignment template for a worker. Schema version 1, the
 * 20-candidate default page and the 16 KiB output ceiling follow
 * planning-with-files/.agents/skills/planning-with-files/plan-inventory.md (MIT).
 *
 * Plan bodies are read only to count checkboxes and to read ultragoal goal statuses.
 */
export declare const PLAN_INVENTORY_SCHEMA_VERSION = 1;
export type PlanKind = 'planner' | 'ultragoal';
export interface PlanInventoryCandidate {
    id: string;
    kind: PlanKind;
    /** Repository-relative path of the plan file or directory. */
    path: string;
    status: 'complete' | 'open' | 'unreadable';
    /** ISO timestamp of the last change. */
    modified_at: string;
    checked: number;
    total: number;
    /** True when the plan is the one the planner or the ultragoal resolver selects. */
    pinned: boolean;
}
export interface PlanInventory {
    schema_version: typeof PLAN_INVENTORY_SCHEMA_VERSION;
    project: string;
    active_plan: string | null;
    candidates: PlanInventoryCandidate[];
    truncated: boolean;
}
export interface ListPlanInventoryOptions {
    limit?: number;
    offset?: number;
    archived?: boolean;
}
export interface PlanMove {
    moved: boolean;
    source: string;
    destination: string;
}
export declare class PlanInventoryError extends Error {
}
/**
 * Lists one page of plans, newest first. The page is cut from the end when its
 * JSON would exceed 16 KiB, and `truncated` is true whenever plans remain unlisted.
 */
export declare function listPlanInventory(directory: string, options?: ListPlanInventoryOptions): Promise<PlanInventory>;
/** Moves an active plan to its archive folder. Without `yes` only previews the move. */
export declare function archivePlan(directory: string, id: string, options: {
    yes: boolean;
}): Promise<PlanMove>;
/** Moves an archived plan back to its active folder. Without `yes` only previews the move. */
export declare function restorePlan(directory: string, id: string, options: {
    yes: boolean;
}): Promise<PlanMove>;
/** Assignment template for a worker. The two `<...>` slots are filled by the parent. */
export declare function planHandoff(directory: string, id: string): Promise<string>;
