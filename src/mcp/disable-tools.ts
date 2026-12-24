import type { ToolCategory } from '../constants/index.js';
import {
  DISABLE_TOOLS_GROUP_MAP as SHARED_DISABLE_TOOLS_GROUP_MAP,
  parseDisabledGroups as parseSharedDisabledGroups,
} from '../../scripts/lib/tool-groups.mjs';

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
