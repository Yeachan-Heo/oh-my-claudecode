import type { UnifiedMcpRegistryEntry } from '../../installer/mcp-registry.js';
export type MigrationSource = 'codex' | 'cursor';
export type MigrationScope = 'project' | 'user';
export type MigrationKind = 'mcp' | 'command' | 'skill' | 'instruction' | 'hook';
export type MigrationAction = 'add' | 'skip-identical' | 'conflict' | 'source-missing' | 'skip-symlink' | 'unsupported' | 'already-read' | 'add-import';
/**
 * A file that apply writes. `content` is the full new file content. `mode` is the permission bits to set after the write
 * (the source file's). Absent: the target keeps its own mode, or gets the default of a new file.
 */
export interface MigrationFileWrite {
    path: string;
    content: Uint8Array;
    mode?: number;
}
export interface MigrationItem {
    kind: MigrationKind;
    action: MigrationAction;
    origin: MigrationSource;
    scope: MigrationScope;
    name?: string;
    source: string;
    target?: string;
    reason?: string;
    /** MCP server entry as read from the source. Values are masked before printing. */
    entry?: UnifiedMcpRegistryEntry;
    /** Files apply writes for this item. Absent when the action writes nothing. */
    writes?: MigrationFileWrite[];
}
export interface MigrationPlan {
    from: MigrationSource;
    scope: MigrationScope;
    projectRoot: string;
    items: MigrationItem[];
    sideEffects: string[];
}
export interface MigrationPlanOptions {
    from: MigrationSource;
    scope: MigrationScope;
    projectRoot: string;
}
