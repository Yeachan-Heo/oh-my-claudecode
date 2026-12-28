import { type UnifiedMcpRegistry } from '../../installer/mcp-registry.js';
import type { MigrationItem, MigrationPlanOptions, MigrationScope } from './types.js';
/** A place that holds servers of the target scope, with the servers it holds. */
export interface TargetHolder {
    path: string;
    entries: UnifiedMcpRegistry;
}
/**
 * The places the target scope holds servers now. A user server can sit in the unified registry and in the Claude config
 * (~/.claude.json), which Claude Code reads, so both are read. The project scope holds its servers in .mcp.json.
 */
export declare function readTargetHolders(scope: MigrationScope, projectRoot: string): TargetHolder[];
/**
 * MCP server items. Each source server gets one action against the target
 * scope: `add`, `skip-identical`, or `conflict`. Nothing is written here.
 */
export declare function planMcpItems(options: MigrationPlanOptions): MigrationItem[];
