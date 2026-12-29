/**
 * The ssh file tools: ssh_read, ssh_write, ssh_edit and ssh_search work on files under the root that the registry stores
 * for a host. The remote side (ssh/remote.ts) resolves every path on the host and refuses one that leaves the root. Text
 * that comes back from the host is framed as untrusted data.
 */
import { z } from 'zod';
import type { ToolDefinition } from './types.js';
/** The ssh file tools, bound to the project of `workingDirectory` (the current project when it is omitted). */
export declare function createSshFileTools(workingDirectory?: string): ToolDefinition<z.ZodRawShape>[];
export declare const sshFileTools: ToolDefinition<z.ZodRawShape>[];
