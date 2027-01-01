/** Name -> category for every tool group that OMC_DISABLE_TOOLS accepts (aliases included). */
export const DISABLE_TOOLS_GROUP_MAP: Readonly<Record<string, string>>;

/** The groups that are on unless OMC_DISABLE_TOOLS names them. */
export const DEFAULT_ON_GROUPS: readonly string[];

/** The groups that are off until OMC_ENABLE_TOOLS names them. */
export const OPT_IN_GROUPS: readonly string[];

/** A group that OMC_ONLY_TOOLS can name. */
export type OnlyToolsGroup = 'memory';

/** The tool names of each OMC_ONLY_TOOLS group. A group lists tool names, not categories. */
export const ONLY_TOOLS_GROUPS: Readonly<Record<OnlyToolsGroup, readonly string[]>>;

/** The group named in OMC_ONLY_TOOLS, or undefined when the value is unset or blank. An unknown name throws. */
export function parseOnlyTools(value: string | undefined): OnlyToolsGroup | undefined;

/** Categories named in OMC_DISABLE_TOOLS; defaults to process.env.OMC_DISABLE_TOOLS. Unknown names are ignored. */
export function parseDisabledGroups(envValue?: string): Set<string>;

/** Opt-in groups named in OMC_ENABLE_TOOLS, and the names that are not opt-in groups. */
export function parseEnabledGroups(envValue?: string): { groups: Set<string>; unknown: string[] };

/** Whether the group is listed in OMC_ENABLE_TOOLS and not in OMC_DISABLE_TOOLS (disabling wins). */
export function isToolGroupEnabled(category: string, enableEnv?: string, disableEnv?: string): boolean;
