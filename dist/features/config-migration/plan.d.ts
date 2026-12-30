import { type UnifiedMcpRegistryEntry } from '../../installer/mcp-registry.js';
import type { MigrationItem, MigrationPlan, MigrationPlanOptions } from './types.js';
export type { MigrationAction, MigrationFileWrite, MigrationItem, MigrationKind, MigrationPlan, MigrationPlanOptions, MigrationScope, MigrationSource, } from './types.js';
/** Env and header values, secret-looking arguments and url credentials never leave the process in a preview; keys stay visible. */
export declare function maskEntry(entry: UnifiedMcpRegistryEntry): UnifiedMcpRegistryEntry;
export declare function buildMigrationPlan(options: MigrationPlanOptions): MigrationPlan;
/** The plan as printed or serialized: no file contents, masked MCP values. */
export declare function publicMigrationPlan(plan: MigrationPlan): Omit<MigrationPlan, 'items'> & {
    items: Array<Omit<MigrationItem, 'writes'>>;
};
