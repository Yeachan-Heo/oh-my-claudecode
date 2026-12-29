/**
 * Loads the custom tools of OMC_ENABLE_TOOLS=custom, from two kinds of file:
 * - a module (.mjs) whose default export is a factory `(api) => tool | tool[]`, with `api = { cwd, exec, logger, z }`.
 *   Schemas must be built from `api.z`, so that the server's converter recognises them;
 * - a command file (.json), see command-tool.ts.
 * A file that does not load, and a tool that fails a check, is skipped and logged.
 */
import type { ToolDef } from '../../mcp/tool-registry.js';
/** The environment the loader reads: passed in, so tests do not change process.env. */
export type CustomToolsEnv = Record<string, string | undefined>;
export interface CustomToolsSource {
    env: CustomToolsEnv;
    cwd: string;
    /** Names of the built-in tools, which a custom tool may not take. */
    reserved: ReadonlySet<string>;
    log: (line: string) => void;
    /** Changes on every reload, so a changed module file is imported again (ESM caches by URL). */
    version: number;
}
/** The directories named in OMC_CUSTOM_TOOLS_PATHS, separated like PATH, resolved from cwd. */
export declare function configuredToolDirs(env?: CustomToolsEnv, cwd?: string): string[];
/**
 * The directories read for custom tools, each once: the global OMC tools directory, the directories of OMC_CUSTOM_TOOLS_PATHS,
 * and the project's tools directory, only when OMC_TRUST_PROJECT_TOOLS=1.
 */
export declare function customToolDirs(env?: CustomToolsEnv, cwd?: string): string[];
/**
 * Loads the custom tools of every directory in customToolDirs. A directory that cannot be read, and a file that fails,
 * is logged and skipped; the others still load. Names are unique across all files.
 */
export declare function loadCustomTools(source: CustomToolsSource): Promise<ToolDef[]>;
