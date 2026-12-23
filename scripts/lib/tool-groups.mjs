/* global process */
// Tool groups of the standalone MCP server: the names used in OMC_DISABLE_TOOLS (every group) and in OMC_ENABLE_TOOLS
// (the opt-in groups), mapped to the categories the registry tags tools with. Dependency-free, so the TypeScript
// registry and the hooks read the same rules.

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
  'agent-result': 'agent-result',
  'repo-map': 'repo-map',
  'agent': 'agent',
  'report-metric': 'report-metric',
  'sqlite': 'sqlite',
  'mermaid': 'mermaid',
  'archive': 'archive',
  'conflict': 'conflict',
  'github': 'github',
  'telegram': 'telegram',
  'codegraph': 'codegraph',
  'hindsight': 'hindsight',
  'research': 'research',
  'ssh': 'ssh',
  'image': 'image',
  'path': 'path',
  'geoip': 'geoip',
  'memory-directives': 'memory-directives',
  'patch': 'patch',
  'encoding': 'encoding',
  'desktop': 'desktop',
  'acp': 'acp',
  'binary': 'binary',
<<<<<<< 6df73afe723298c034601bd04a8a5426521bb4f4
  'sandbox': 'sandbox',
  'effect': 'effect',
||||||| merged common ancestors
<<<<<<<<< Temporary merge branch 1
  'patch': 'patch',
  'encoding': 'encoding',
||||||||| 60fd103643
=========
  'memory-directives': 'memory-directives',
>>>>>>>>> Temporary merge branch 2
=======
  'edit': 'edit',
  'debug': 'debug',
  'patch': 'patch',
  'encoding': 'encoding',
  'memory-directives': 'memory-directives',
>>>>>>> 82f282ac84d546816748fb918fd4024c89df9199
  'artifact': 'artifact',
};

// Groups that are off until OMC_ENABLE_TOOLS names them.
const OPT_IN_GROUPS = [
  'sqlite',
  'mermaid',
  'archive',
  'conflict',
  'github',
  'telegram',
  'codegraph',
  'hindsight',
  'research',
  'ssh',
  'image',
  'path',
  'geoip',
<<<<<<< 6df73afe723298c034601bd04a8a5426521bb4f4
  'memory-directives',
||||||| merged common ancestors
  'acp',
  'binary',
<<<<<<<<< Temporary merge branch 1
=======
  'acp',
  'binary',
  'edit',
  'debug',
>>>>>>> 82f282ac84d546816748fb918fd4024c89df9199
  'patch',
  'encoding',
<<<<<<< 6df73afe723298c034601bd04a8a5426521bb4f4
  'acp',
  'binary',
  'sandbox',
  'effect',
||||||| merged common ancestors
||||||||| 60fd103643
=========
  'memory-directives',
>>>>>>>>> Temporary merge branch 2
=======
  'memory-directives',
>>>>>>> 82f282ac84d546816748fb918fd4024c89df9199
  'artifact',
];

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
  if (!parseEnabledGroups(enableEnv).groups.has(category)) return false;
  return !parseGroupList(disableEnv).groups.has(category);
}

export { DISABLE_TOOLS_GROUP_MAP, OPT_IN_GROUPS, parseDisabledGroups, parseEnabledGroups, isToolGroupEnabled };
