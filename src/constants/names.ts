/**
 * Shared Constants Registry
 *
 * Canonical string constants for tool categories and hook events.
 * Eliminates scattered string literals across the codebase.
 */

// Tool categories
export const TOOL_CATEGORIES = {
  LSP: 'lsp',
  AST: 'ast',
  PYTHON: 'python',
  STATE: 'state',
  NOTEPAD: 'notepad',
  MEMORY: 'memory',
  TRACE: 'trace',
  SKILLS: 'skills',
  INTEROP: 'interop',
  SHARED_MEMORY: 'shared-memory',
  DEEPINIT: 'deepinit',
  WIKI: 'wiki',
  TASK_LIST: 'task-list',
  AGENT_RESULT: 'agent-result',
  REPO_MAP: 'repo-map',
  SQLITE: 'sqlite',
  MERMAID: 'mermaid',
  ARCHIVE: 'archive',
  CONFLICT: 'conflict',
  GITHUB: 'github',
  TELEGRAM: 'telegram',
  CODEGRAPH: 'codegraph',
  HINDSIGHT: 'hindsight',
  RESEARCH: 'research',
  SSH: 'ssh',
  IMAGE: 'image',
  PATH: 'path',
  GEOIP: 'geoip',
  MEMORY_DIRECTIVES: 'memory-directives',
  REPORT_METRIC: 'report-metric',
  PATCH: 'patch',
  ENCODING: 'encoding',
  DESKTOP: 'desktop',
  AGENT: 'agent',
  ACP: 'acp',
  BINARY: 'binary',
<<<<<<< 6df73afe723298c034601bd04a8a5426521bb4f4
  SANDBOX: 'sandbox',
  EFFECT: 'effect',
||||||| merged common ancestors
<<<<<<<<< Temporary merge branch 1
  PATCH: 'patch',
  ENCODING: 'encoding',
||||||||| 60fd103643
=========
  MEMORY_DIRECTIVES: 'memory-directives',
>>>>>>>>> Temporary merge branch 2
=======
  EDIT: 'edit',
  DEBUG: 'debug',
  PATCH: 'patch',
  ENCODING: 'encoding',
  MEMORY_DIRECTIVES: 'memory-directives',
>>>>>>> 82f282ac84d546816748fb918fd4024c89df9199
  ARTIFACT: 'artifact',
} as const;
export type ToolCategory = typeof TOOL_CATEGORIES[keyof typeof TOOL_CATEGORIES];

// Hook event names
export const HOOK_EVENTS = {
  PRE_TOOL_USE: 'PreToolUse',
  POST_TOOL_USE: 'PostToolUse',
  SESSION_START: 'SessionStart',
  STOP: 'Stop',
  NOTIFICATION: 'Notification',
  USER_PROMPT_SUBMIT: 'UserPromptSubmit',
  PRE_COMPACT: 'PreCompact',
} as const;
export type HookEvent = typeof HOOK_EVENTS[keyof typeof HOOK_EVENTS];
