import type { MigrationAction, MigrationKind, MigrationPlan } from './types.js';
export interface ApplyOptions {
    overwrite: boolean;
}
export interface AppliedItem {
    kind: MigrationKind;
    name?: string;
    action: MigrationAction;
    target?: string;
    reason?: string;
}
export interface ApplyResult {
    id: string;
    manifestPath: string;
    written: AppliedItem[];
    skipped: AppliedItem[];
    /** Imported user servers that Codex keeps from its own manual [mcp_servers.<name>] table, so the import did not reach Codex. */
    codexKept: string[];
    /** The plan's side effects, so a run that writes secrets states it in its own output. */
    sideEffects: string[];
}
export interface RollbackRefusal {
    target: string;
    name?: string;
    /** hard-links and not-writable: the target cannot take its bytes back, so rollback refuses before any write. */
    reason: 'changed-since-apply' | 'hard-links' | 'not-writable';
}
export interface RollbackResult {
    id: string;
    /** Server names removed from their target. */
    removed: string[];
    /** Server names put back to the entry they had before apply. */
    reverted: string[];
    restoredFiles: string[];
    removedFiles: string[];
    refused: RollbackRefusal[];
    /** Set when a user-scope rollback was refused: the copy of the user-scope targets as they were before apply. */
    userBeforeFile?: string;
    /** Set with userBeforeFile when apply stopped before it read the user-scope targets afterwards: the manifest has no record of what it left. */
    applyUnfinished?: boolean;
}
/** Writes the plan's items. The order is fixed: read the before state, persist
 * entries and copies before the first target write, write the targets, then
 * write the manifest. Without a manifest there is nothing to roll back, so a
 * failure part-way writes the manifest for what was written, and reports its id.
 */
export declare function applyMigrationPlan(plan: MigrationPlan, options: ApplyOptions): ApplyResult;
/**
 * Undoes one apply. A file whose bytes still match what apply wrote is restored
 * exactly. A project server whose entry still matches its recorded hash is removed
 * or reverted. User scope is all or nothing: when one of its four targets changed
 * since apply, nothing is written and every user record stays in the manifest, with
 * the changed targets named (a target that cannot take its bytes back counts too); otherwise every user target goes back to its state
 * before apply. Anything else changed since apply is refused and named. A rollback
 * that fails part-way leaves each target before or after apply, and rewrites the
 * manifest with the records it did not settle, so a retry is correct.
 */
export declare function rollbackMigration(id: string, projectRoot: string): RollbackResult;
