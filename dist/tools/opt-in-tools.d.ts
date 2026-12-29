/**
 * Tools of the opt-in groups (OMC_ENABLE_TOOLS). A group is off by default: its tools are registered only when the
 * group is named in OMC_ENABLE_TOOLS and not named in OMC_DISABLE_TOOLS; the default-on groups (DEFAULT_ON_GROUPS) need no name and are listed by buildDefaultOnTools. Each group adds one row to buildOptInTools.
 */
import type { ToolDef } from '../mcp/tool-registry.js';
/** The environment the registry reads: passed in, so tests do not change process.env. */
export type OptInEnv = Record<string, string | undefined>;
/**
 * Tools of the enabled opt-in groups, each tagged with its category. With the default environment the list is empty.
 * Each group step adds one row, for example:
 *   ...(groupOn(TOOL_CATEGORIES.SQLITE, env) ? tagCategory(sqliteTools, TOOL_CATEGORIES.SQLITE) : []),
 */
export declare function buildOptInTools(env?: OptInEnv): ToolDef[];
/**
 * Tools of the default-on groups (DEFAULT_ON_GROUPS): registered unless OMC_DISABLE_TOOLS names the group, with no
 * OMC_ENABLE_TOOLS name needed. Kept apart from buildOptInTools, so buildOptInTools lists only the groups that are enabled by name.
 * Full registries (buildAllTools, the SDK aggregate in tools/index.ts) add this list next to buildOptInTools.
 */
export declare function buildDefaultOnTools(env?: OptInEnv): ToolDef[];
/**
 * The output tools (output_search, output_fetch) are on with OMC_OUTPUT_INDEX=1, and with the sandbox-run group, whose replies name
 * them. OMC_DISABLE_TOOLS=output still hides them, by their category. Each registry adds them once, from this function.
 */
export declare function outputToolsEnabled(env?: OptInEnv): boolean;
/**
 * Tools of the custom group: custom_tools_reload and the custom tools loaded by the standalone server. The group is served by
 * the standalone registry only (tool-registry.ts buildAllTools). Only the standalone server configures the custom tool source
 * (standalone-server.ts main), so the in-process server (omc-tools-server.ts) and the SDK aggregate (tools/index.ts) leave it out.
 */
export declare function buildCustomTools(env?: OptInEnv): ToolDef[];
/**
 * Server instructions for the opt-in groups: one index line that names each group with a registered tool, in
 * OPT_IN_GROUPS order. `tools` is the list the server exposes (after OMC_DISABLE_TOOLS): every registration gate has
 * already decided what is in it, so a group is listed only when the list holds one of its tools. undefined when no
 * group is listed, so the default server sends no instructions.
 */
export declare function optInInstructions(tools: ToolDef[]): string | undefined;
