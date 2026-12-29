import { Command } from 'commander';
import type { ToolDef } from '../../mcp/tool-registry.js';
export interface ToolsCommandOptions {
    /** Environment the policy and the registry read; defaults to process.env. */
    env?: NodeJS.ProcessEnv;
    /** Registry to serve; defaults to the registry built from `env`. */
    tools?: readonly ToolDef[];
}
export declare function toolsCommand(options?: ToolsCommandOptions): Command;
