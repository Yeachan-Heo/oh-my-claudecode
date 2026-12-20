/**
 * Tools of the opt-in groups (OMC_ENABLE_TOOLS). A group is off by default: its tools are registered only when the
 * group is named in OMC_ENABLE_TOOLS and not named in OMC_DISABLE_TOOLS. Each group adds one row to buildOptInTools.
 */

import type { ToolDef } from '../mcp/tool-registry.js';
import { OPT_IN_GROUPS, isToolGroupEnabled } from '../../scripts/lib/tool-groups.mjs';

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
 * Server instructions for the enabled opt-in groups: one index line that names each enabled group and its registered
 * tools, in OPT_IN_GROUPS order. A group with no registered tool is named alone. `tools` is the list the server exposes
 * (after OMC_DISABLE_TOOLS). undefined when no opt-in group is enabled, so the default server sends no instructions.
 */
export function optInInstructions(tools: ToolDef[], env: OptInEnv = process.env): string | undefined {
  const groups = OPT_IN_GROUPS.filter((group) =>
    isToolGroupEnabled(group, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS),
  ).map((group) => {
    const names = tools.filter((tool) => tool.category === group).map((tool) => tool.name);
    return names.length > 0 ? `${group} (${names.join(', ')})` : group;
  });
  return groups.length > 0
    ? `Opt-in tools: ${groups.join('; ')}. Each tool's description says when to use it.`
    : undefined;
}
