/**
 * Custom tools that run a shell command from a JSON file: { name, description, command, params, timeoutMs }.
 *
 * Each parameter reaches the command only as an environment variable, and the JSON input as stdin. The command text
 * is checked once, when the file loads, with the Bash rules: the role guard's verify profile, and the intercept rules
 * in force (OMC_BASH_INTERCEPT). A refused command is not registered.
 */
import type { ToolDef } from '../../mcp/tool-registry.js';
/** The reason the Bash rules refuse a command text, or null when they accept it. */
export declare function commandRefusal(command: string, env: Record<string, string | undefined>): string | null;
/**
 * The tool a command file describes, or the reason it is refused. Throws only for a value of the wrong JSON shape
 * that cannot be read at all.
 */
export declare function commandTool(raw: unknown, env: Record<string, string | undefined>): {
    ok: true;
    tool: ToolDef;
} | {
    ok: false;
    reason: string;
};
/** Kills the process group of every running command. The server calls it at shutdown, before it exits. */
export declare function killActiveCustomCommands(): void;
