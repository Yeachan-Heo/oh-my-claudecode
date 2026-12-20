/**
 * Tools of the opt-in groups (OMC_ENABLE_TOOLS). A group is off by default: its tools are registered only when the
 * group is named in OMC_ENABLE_TOOLS and not named in OMC_DISABLE_TOOLS. Each group adds one row to buildOptInTools.
 */

import type { ToolDef } from '../mcp/tool-registry.js';
import { OPT_IN_GROUPS } from '../../scripts/lib/tool-groups.mjs';

/** The environment the registry reads: passed in, so tests do not change process.env. */
export type OptInEnv = Record<string, string | undefined>;

/**
 * Tools of the enabled opt-in groups, each tagged with its category. With the default environment the list is empty.
 * Each group step adds one row, for example:
 *   ...(isToolGroupEnabled(TOOL_CATEGORIES.SQLITE, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
 *     ? tagCategory(sqliteTools, TOOL_CATEGORIES.SQLITE) : []),
 */
export function buildOptInTools(env: OptInEnv = process.env): ToolDef[] {
  return [];
}

/**
 * Server instructions for the opt-in groups: one index line that names each group with a registered tool, in
 * OPT_IN_GROUPS order. `tools` is the list the server exposes (after OMC_DISABLE_TOOLS): every registration gate has
 * already decided what is in it, so a group is listed only when the list holds one of its tools. undefined when no
 * group is listed, so the default server sends no instructions.
 */
export function optInInstructions(tools: ToolDef[]): string | undefined {
  if (!Array.isArray(tools)) {
    throw new TypeError(`optInInstructions(tools) takes the exposed tool list (ToolDef[]), got ${typeof tools}`);
  }
  const groups = OPT_IN_GROUPS.filter((group) => tools.some((tool) => tool.category === group));
  return groups.length > 0 ? `Opt-in tool groups on: ${groups.join(', ')}` : undefined;
}
