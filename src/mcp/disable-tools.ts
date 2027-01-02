import type { ToolCategory } from '../constants/index.js';
import {
  DISABLE_TOOLS_GROUP_MAP as SHARED_DISABLE_TOOLS_GROUP_MAP,
  ONLY_TOOLS_GROUPS,
  parseDisabledGroups as parseSharedDisabledGroups,
  parseOnlyTools as parseSharedOnlyTools,
  type OnlyToolsGroup,
} from '../../scripts/lib/tool-groups.mjs';

export type { OnlyToolsGroup };

/**
 * Map from user-facing OMC_DISABLE_TOOLS group names to ToolCategory values.
 * Supports both canonical names and common aliases. The map lives in scripts/lib/tool-groups.mjs.
 */
export const DISABLE_TOOLS_GROUP_MAP = SHARED_DISABLE_TOOLS_GROUP_MAP as Record<string, ToolCategory>;

/**
 * Parse OMC_DISABLE_TOOLS env var value into a Set of disabled ToolCategory values.
 *
 * Accepts a comma-separated list of group names (case-insensitive).
 * Unknown names are silently ignored.
 *
 * @param envValue - The env var value to parse. Defaults to process.env.OMC_DISABLE_TOOLS.
 * @returns Set of ToolCategory values that should be disabled.
 *
 * @example
 * // OMC_DISABLE_TOOLS=lsp,python-repl,project-memory
 * parseDisabledGroups(); // Set { 'lsp', 'python', 'memory' }
 */
export function parseDisabledGroups(envValue?: string): Set<ToolCategory> {
  return parseSharedDisabledGroups(envValue) as Set<ToolCategory>;
}

/**
 * The group named in OMC_ONLY_TOOLS, or undefined when the value is unset or blank. An unknown name throws.
 */
export function parseOnlyTools(value: string | undefined): OnlyToolsGroup | undefined {
  return parseSharedOnlyTools(value);
}

/**
 * Keeps the tools that the OMC_ONLY_TOOLS group names, matched by tool name and in their order. No group keeps every tool.
 * OMC_DISABLE_TOOLS still applies on top, through filterDisabledTools.
 */
export function filterOnlyTools<T extends { name: string }>(
  tools: T[],
  group: OnlyToolsGroup | undefined,
): T[] {
  if (group === undefined) return tools;
  const names = new Set<string>(ONLY_TOOLS_GROUPS[group]);
  return tools.filter(tool => names.has(tool.name));
}

export function tagCategory<T extends { name: string }>(
  tools: T[],
  category: ToolCategory,
): (T & { category: ToolCategory })[] {
  return tools.map(t => ({ ...t, category }));
}

export function filterDisabledTools<T extends { category?: ToolCategory }>(
  tools: T[],
  envValue?: string,
): T[] {
  const disabledGroups = parseDisabledGroups(envValue);
  if (disabledGroups.size === 0) return tools;

  return tools.filter(tool => !tool.category || !disabledGroups.has(tool.category));
}
