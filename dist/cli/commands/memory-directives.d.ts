import { type DirectiveEntry } from '../../hooks/project-memory/directive-lifecycle.js';
export interface MemoryDirectivesOptions {
    json?: boolean;
    workingDirectory?: string;
}
interface LoggerLike {
    log: (message?: unknown) => void;
    error: (message?: unknown) => void;
}
/**
 * List the directives of the project memory that applies to the working directory.
 * Uses the same root and entry shape as the project_memory_read MCP tool.
 */
export declare function memoryDirectivesListCommand(options: MemoryDirectivesOptions, logger?: LoggerLike): Promise<DirectiveEntry[]>;
/**
 * Remove one directive by id. Returns the process exit code: 0 on success, 1 on failure.
 */
export declare function memoryDirectivesRemoveCommand(id: string, options: MemoryDirectivesOptions, logger?: LoggerLike): Promise<number>;
export {};
