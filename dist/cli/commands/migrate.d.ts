import { type MigrationPlan } from '../../features/config-migration/plan.js';
export interface MigrateCommandOptions {
    from?: string;
    scope?: string;
    json?: boolean;
    apply?: boolean;
    overwrite?: boolean;
    rollback?: string;
}
interface LoggerLike {
    log: (message?: unknown) => void;
    error: (message?: unknown) => void;
}
export declare function formatMigrationPlan(plan: MigrationPlan): string;
/**
 * `omc migrate`. Without --apply it previews. With --apply it writes the plan
 * and prints the rollback id. --rollback <id> undoes an earlier apply.
 * Returns the process exit code.
 */
export declare function migrateCommand(options: MigrateCommandOptions, logger?: LoggerLike): number;
export {};
