/* global process */
// Tool groups of the standalone MCP server: the names used in OMC_DISABLE_TOOLS (every group) and in OMC_ENABLE_TOOLS
// (the opt-in groups), mapped to the categories the registry tags tools with. OMC_ONLY_TOOLS names a group of tool
// names instead (ONLY_TOOLS_GROUPS). Dependency-free, so the TypeScript registry and the hooks read the same rules.

// Name -> category. Aliases map to the same category as their canonical name.
const DISABLE_TOOLS_GROUP_MAP = {
  'lsp': 'lsp',
  'ast': 'ast',
  'python': 'python',
  'python-repl': 'python',
  'trace': 'trace',
  'state': 'state',
  'notepad': 'notepad',
  'memory': 'memory',
  'project-memory': 'memory',
  'skills': 'skills',
  'interop': 'interop',
  'shared-memory': 'shared-memory',
  'deepinit': 'deepinit',
  'deepinit-manifest': 'deepinit',
  'wiki': 'wiki',
  'task-list': 'task-list',
  'stuck-report': 'stuck-report',
  'agent-result': 'agent-result',
  'repo-map': 'repo-map',
  'agent': 'agent',
  'report-metric': 'report-metric',
  'wish': 'wish',
  'output': 'output',
  'recall': 'recall',
  'review': 'review',
  'sqlite': 'sqlite',
  'mermaid': 'mermaid',
  'archive': 'archive',
  'conflict': 'conflict',
  'github': 'github',
  'github-write': 'github-write',
  'gitlab': 'gitlab',
  'telegram': 'telegram',
  'codegraph': 'codegraph',
  'semantic': 'semantic',
  'code': 'code',
  'hindsight': 'hindsight',
  'research': 'research',
  'ssh': 'ssh',
  'ssh-files': 'ssh-files',
  'remote': 'remote',
  'image': 'image',
  'path': 'path',
  'geoip': 'geoip',
  'desktop': 'desktop',
  'acp': 'acp',
  'binary': 'binary',
  'edit': 'edit',
  'debug': 'debug',
  'patch': 'patch',
  'encoding': 'encoding',
  'memory-directives': 'memory-directives',
  'sandbox': 'sandbox',
  'sandbox-run': 'sandbox-run',
  'effect': 'effect',
  'artifact': 'artifact',
  'x': 'x',
  'media': 'media',
  'jq': 'jq',
  'homeassistant': 'homeassistant',
  'voice': 'voice',
  'channels': 'channels',
  'custom': 'custom',
  'document': 'document',
  'mem': 'mem',
  'compress': 'compress',
  'secrets': 'secrets',
  'a2a': 'a2a',
  'testreport': 'testreport',
  'web': 'web',
  'offload': 'offload',
  'vision': 'vision',
  'info': 'info',
  'ext': 'ext',
  'meetings': 'meetings',
  'skill-mcp': 'skill-mcp',
  'tts': 'tts',
  'music': 'music',
};

// Groups that are on unless OMC_DISABLE_TOOLS names them: OMC_ENABLE_TOOLS does not need to name them.
const DEFAULT_ON_GROUPS = ['document'];

// Groups that are off until OMC_ENABLE_TOOLS names them.
const OPT_IN_GROUPS = [
  'sqlite',
  'mermaid',
  'archive',
  'conflict',
  'github',
  'github-write',
  'gitlab',
  'telegram',
  'codegraph',
  'hindsight',
  'research',
  'ssh',
  'ssh-files',
  'remote',
  'image',
  'path',
  'geoip',
  'acp',
  'binary',
  'edit',
  'debug',
  'patch',
  'encoding',
  'memory-directives',
  'sandbox',
  'sandbox-run',
  'effect',
  'artifact',
  'x',
  'jq',
  'homeassistant',
  'voice',
  'channels',
  'custom',
  'code',
  'mem',
  'compress',
  'review',
  'secrets',
  'a2a',
  'testreport',
  'web',
  'offload',
  'vision',
  'info',
  'media',
  'meetings',
  'tts',
  'music',
];

// Groups that OMC_ONLY_TOOLS can name. A group lists tool names, not categories: the server lists only these tools.
const ONLY_TOOLS_GROUPS = {
  memory: ['memory_save', 'memory_entry', 'recall_search'],
};

function parseGroupList(value) {
  const groups = new Set();
  const unknown = [];
  if (!value || !value.trim()) return { groups, unknown };
  for (const name of value.split(',')) {
    const trimmed = name.trim().toLowerCase();
    if (!trimmed) continue;
    const category = DISABLE_TOOLS_GROUP_MAP[trimmed];
    if (category === undefined) unknown.push(trimmed);
    else groups.add(category);
  }
  return { groups, unknown };
}

/**
 * Categories named in OMC_DISABLE_TOOLS. Unknown names are ignored.
 * @param {string} [envValue] defaults to process.env.OMC_DISABLE_TOOLS
 * @returns {Set<string>}
 */
function parseDisabledGroups(envValue) {
  return parseGroupList(envValue ?? process.env.OMC_DISABLE_TOOLS).groups;
}

/**
 * Opt-in categories named in OMC_ENABLE_TOOLS. Names that are not opt-in groups are returned in `unknown`
 * (a group that is always on, such as lsp, is unknown here too). Unset means no group.
 * @param {string} [envValue]
 * @returns {{ groups: Set<string>, unknown: string[] }}
 */
function parseEnabledGroups(envValue) {
  const groups = new Set();
  const unknown = [];
  if (!envValue || !envValue.trim()) return { groups, unknown };
  for (const name of envValue.split(',')) {
    const trimmed = name.trim().toLowerCase();
    if (!trimmed) continue;
    if (OPT_IN_GROUPS.includes(trimmed)) groups.add(trimmed);
    else unknown.push(trimmed);
  }
  return { groups, unknown };
}

/**
 * Whether the group of `category` is on: listed in OMC_ENABLE_TOOLS and not listed in OMC_DISABLE_TOOLS.
 * Disabling wins. Unlike parseDisabledGroups, an unset value is an empty list here, not process.env.
 * @param {string} category
 * @param {string} [enableEnv]
 * @param {string} [disableEnv]
 * @returns {boolean}
 */
function isToolGroupEnabled(category, enableEnv, disableEnv) {
  if (!DEFAULT_ON_GROUPS.includes(category) && !parseEnabledGroups(enableEnv).groups.has(category)) return false;
  return !parseGroupList(disableEnv).groups.has(category);
}

/**
 * The group named in OMC_ONLY_TOOLS, or undefined when the value is unset or blank. An unknown name throws, so a
 * server started with a misspelt group stops instead of listing every tool.
 * @param {string | undefined} value the value of OMC_ONLY_TOOLS
 * @returns {string | undefined}
 */
function parseOnlyTools(value) {
  if (!value || !value.trim()) return undefined;
  const name = value.trim().toLowerCase();
  if (!Object.hasOwn(ONLY_TOOLS_GROUPS, name)) {
    throw new Error(`OMC_ONLY_TOOLS names an unknown group: ${name} (known: ${Object.keys(ONLY_TOOLS_GROUPS).join(', ')})`);
  }
  return name;
}

export {
  DEFAULT_ON_GROUPS,
  DISABLE_TOOLS_GROUP_MAP,
  OPT_IN_GROUPS,
  ONLY_TOOLS_GROUPS,
  parseDisabledGroups,
  parseEnabledGroups,
  parseOnlyTools,
  isToolGroupEnabled,
};
