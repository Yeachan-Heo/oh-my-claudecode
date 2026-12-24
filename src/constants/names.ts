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
  WISH: 'wish',
  OUTPUT: 'output',
  RECALL: 'recall',
  SQLITE: 'sqlite',
  MERMAID: 'mermaid',
  ARCHIVE: 'archive',
  CONFLICT: 'conflict',
  GITHUB: 'github',
  GITLAB: 'gitlab',
  TELEGRAM: 'telegram',
  CODEGRAPH: 'codegraph',
  SEMANTIC: 'semantic',
  HINDSIGHT: 'hindsight',
  RESEARCH: 'research',
  SSH: 'ssh',
  SSH_FILES: 'ssh-files',
  REMOTE: 'remote',
  IMAGE: 'image',
  PATH: 'path',
  GEOIP: 'geoip',
  REPORT_METRIC: 'report-metric',
  DESKTOP: 'desktop',
  AGENT: 'agent',
  ACP: 'acp',
  BINARY: 'binary',
  EDIT: 'edit',
  DEBUG: 'debug',
  PATCH: 'patch',
  ENCODING: 'encoding',
  MEMORY_DIRECTIVES: 'memory-directives',
  SANDBOX: 'sandbox',
  SANDBOX_RUN: 'sandbox-run',
  EFFECT: 'effect',
  ARTIFACT: 'artifact',
  X: 'x',
  MEDIA: 'media',
  CUSTOM: 'custom',
  DOCUMENT: 'document',
  SKILL_MCP: 'skill-mcp',
  MEM: 'mem',
  REVIEW: 'review',
  SECRETS: 'secrets',
  INFO: 'info',
  EXT: 'ext',
  MEETINGS: 'meetings',
  TTS: 'tts',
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
