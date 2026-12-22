/**
 * Tools of the opt-in groups (OMC_ENABLE_TOOLS). A group is off by default: its tools are registered only when the
 * group is named in OMC_ENABLE_TOOLS and not named in OMC_DISABLE_TOOLS. Each group adds one row to buildOptInTools.
 */
import type { ToolDef } from '../mcp/tool-registry.js';
/** The environment the registry reads: passed in, so tests do not change process.env. */
export type OptInEnv = Record<string, string | undefined>;
/**
 * Tools of the enabled opt-in groups, each tagged with its category. With the default environment the list is empty.
 * Each group step adds one row, for example:
 *   ...(isToolGroupEnabled(TOOL_CATEGORIES.SQLITE, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
 *     ? tagCategory(sqliteTools, TOOL_CATEGORIES.SQLITE) : []),
 */
export declare function buildOptInTools(env?: OptInEnv): ToolDef[];
/**
 * Server instructions for the enabled opt-in groups: one line per enabled group, in OPT_IN_GROUPS order.
 * undefined when no opt-in group is enabled, so the default server sends no instructions.
 */
export declare function optInInstructions(env?: OptInEnv): string | undefined;
